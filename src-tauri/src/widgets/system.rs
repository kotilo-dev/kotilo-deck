//! System widget backend: `sysinfo` CPU/RAM/network/disk (portable), GPU and battery via
//! `platform::current()`.
//!
//! Sampling is ref-counted: a single sampler thread runs at 1 Hz only while at least one
//! widget is subscribed, and exits as soon as the count drops to zero (idle budget).

use std::collections::HashMap;
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::Serialize;
use sysinfo::{
    CpuRefreshKind, DiskRefreshKind, Disks, MemoryRefreshKind, Networks, ProcessRefreshKind,
    ProcessesToUpdate, System, MINIMUM_CPU_UPDATE_INTERVAL,
};
use tauri::{AppHandle, Emitter, State};

use super::watch::{Owner, Subscription};
use crate::platform;
pub use crate::platform::BatteryStat;

pub const EVENT_SAMPLE: &str = "system://sample";
const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const TOP_N: usize = 5;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSample {
    pub t: i64,
    pub cpu: f32,
    pub per_core: Vec<f32>,
    pub mem_used: u64,
    pub mem_total: u64,
    pub gpu: Option<f32>,
    pub net: Option<NetRate>,
    pub disk: Option<DiskStat>,
    pub battery: Option<BatteryStat>,
}

/// Bytes per second, summed over the non-loopback interfaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetRate {
    pub rx_bps: u64,
    pub tx_bps: u64,
}

/// The system disk: space plus throughput in bytes per second.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskStat {
    pub used: u64,
    pub total: u64,
    pub read_bps: u64,
    pub write_bps: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub cpu_name: String,
    pub cores: usize,
    pub gpu_name: Option<String>,
    pub mem_total: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub name: String,
    pub cpu: f32,
    pub memory: u64,
}

/// Subscriber counts + the stop handle of the running sampler (dropping it stops the thread).
#[derive(Default)]
pub struct Sampler(Subscription<Sender<()>>);

/// The PDH `\GPU Engine(*)` wildcard query is the costliest part of a sample, so the GPU
/// value is refreshed at most every [`GPU_INTERVAL`] and reused in between.
const GPU_INTERVAL: Duration = Duration::from_secs(3);
/// Disk space and throughput change slowly; refreshed at most this often.
const DISK_INTERVAL: Duration = Duration::from_secs(5);
/// A battery drains over hours.
const BATTERY_INTERVAL: Duration = Duration::from_secs(30);

/// Re-reads a value at most once per `interval` and reuses the last one in between.
struct Throttle<T: Clone> {
    interval: Duration,
    last: Option<(Instant, T)>,
}

impl<T: Clone> Throttle<T> {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            last: None,
        }
    }

    fn get(&mut self, now: Instant, read: impl FnOnce() -> T) -> T {
        if let Some((at, v)) = &self.last {
            if now.saturating_duration_since(*at) < self.interval {
                return v.clone();
            }
        }
        let v = read();
        self.last = Some((now, v.clone()));
        v
    }
}

/// Bytes moved over `elapsed`, as whole bytes per second (0 for a zero interval).
fn rate_bps(bytes: u64, elapsed: Duration) -> u64 {
    let secs = elapsed.as_secs_f64();
    if secs <= 0.0 {
        return 0;
    }
    (bytes as f64 / secs).round() as u64
}

fn is_loopback(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n == "lo" || n.starts_with("lo:") || n.contains("loopback")
}

/// Virtual, bridge and tunnel adapters: their traffic is also counted on the physical NIC
/// underneath, so summing them would double-count.
fn is_virtual_iface(name: &str) -> bool {
    const PREFIXES: [&str; 13] = [
        "vethernet",
        "docker",
        "br-",
        "veth",
        "virbr",
        "vmnet",
        "vboxnet",
        "tun",
        "tap",
        "wg",
        "utun",
        "zt",
        "tailscale",
    ];
    const PARTS: [&str; 10] = [
        "hyper-v",
        "vmware",
        "virtualbox",
        "wsl",
        "tap-",
        "wireguard",
        "tailscale",
        "zerotier",
        "loopback",
        "npcap",
    ];
    let n = name.to_ascii_lowercase();
    PREFIXES.iter().any(|p| n.starts_with(p)) || PARTS.iter().any(|p| n.contains(p))
}

/// Network rate from cumulative `(name, rx_total, tx_total)` counters against the previous
/// totals. Interfaces missing from `prev` (just appeared) are skipped so their whole history
/// doesn't show up as one spike; loopback is ignored. `None` without a comparable interface.
fn net_rate<'a>(
    prev: &HashMap<String, (u64, u64)>,
    cur: impl IntoIterator<Item = (&'a str, u64, u64)>,
    elapsed: Duration,
) -> Option<NetRate> {
    let (mut rx, mut tx, mut any) = (0u64, 0u64, false);
    for (name, r, t) in cur {
        if is_loopback(name) || is_virtual_iface(name) {
            continue;
        }
        if let Some(&(pr, pt)) = prev.get(name) {
            any = true;
            rx = rx.saturating_add(r.saturating_sub(pr));
            tx = tx.saturating_add(t.saturating_sub(pt));
        }
    }
    any.then(|| NetRate {
        rx_bps: rate_bps(rx, elapsed),
        tx_bps: rate_bps(tx, elapsed),
    })
}

struct NetSampler {
    nets: Networks,
    prev: HashMap<String, (u64, u64)>,
    at: Instant,
}

impl NetSampler {
    fn new() -> Self {
        let nets = Networks::new_with_refreshed_list();
        let prev = Self::totals(&nets);
        Self {
            nets,
            prev,
            at: Instant::now(),
        }
    }

    fn totals(nets: &Networks) -> HashMap<String, (u64, u64)> {
        nets.iter()
            .map(|(n, d)| (n.clone(), (d.total_received(), d.total_transmitted())))
            .collect()
    }

    fn sample(&mut self, now: Instant) -> Option<NetRate> {
        self.nets.refresh(true);
        let elapsed = now.saturating_duration_since(self.at);
        let rate = net_rate(
            &self.prev,
            self.nets
                .iter()
                .map(|(n, d)| (n.as_str(), d.total_received(), d.total_transmitted())),
            elapsed,
        );
        self.prev = Self::totals(&self.nets);
        self.at = now;
        rate
    }
}

/// Mount point of the system disk: `%SystemDrive%\` on Windows, `/` elsewhere.
fn system_root() -> String {
    if cfg!(windows) {
        let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        format!("{}\\", drive.trim_end_matches(['\\', '/']))
    } else {
        "/".into()
    }
}

/// Mount-point comparison tolerant of trailing separators and (Windows) letter case.
fn is_system_mount(mount: &Path, root: &str) -> bool {
    let trim = |s: &str| s.trim_end_matches(['\\', '/']).to_ascii_lowercase();
    trim(&mount.to_string_lossy()) == trim(root)
}

fn disk_kind() -> DiskRefreshKind {
    DiskRefreshKind::nothing().with_storage().with_io_usage()
}

/// Re-enumerating the disk list touches every volume (network shares, optical drives), so it
/// happens once and again only while the system disk is missing, at most this often.
const DISK_RELIST_INTERVAL: Duration = Duration::from_secs(60);

struct DiskSampler {
    disks: Disks,
    /// Index of the system disk in `disks`; only this disk is ever refreshed.
    idx: Option<usize>,
    listed_at: Option<Instant>,
    /// The next refresh only primes the I/O counters (rates would be a since-boot spike).
    prime: bool,
    root: String,
    at: Instant,
}

impl DiskSampler {
    fn new() -> Self {
        Self {
            disks: Disks::new(),
            idx: None,
            listed_at: None,
            prime: false,
            root: system_root(),
            at: Instant::now(),
        }
    }

    fn locate(&mut self, now: Instant) {
        let due = self.listed_at.map_or(true, |at| {
            now.saturating_duration_since(at) >= DISK_RELIST_INTERVAL
        });
        if self.idx.is_some() || !due {
            return;
        }
        self.listed_at = Some(now);
        // Names and mount points only: no space or I/O query on volumes we don't need.
        self.disks
            .refresh_specifics(true, DiskRefreshKind::nothing());
        self.idx = self
            .disks
            .list()
            .iter()
            .position(|d| is_system_mount(d.mount_point(), &self.root));
        self.prime = self.idx.is_some();
        self.at = now;
    }

    /// Throughput is averaged over the real time since the previous refresh.
    fn sample(&mut self, now: Instant) -> Option<DiskStat> {
        self.locate(now);
        let d = self.disks.list_mut().get_mut(self.idx?)?;
        d.refresh_specifics(disk_kind());
        let elapsed = now.saturating_duration_since(self.at);
        self.at = now;
        let priming = std::mem::take(&mut self.prime);
        let u = d.usage();
        let (read_bps, write_bps) = if priming {
            (0, 0)
        } else {
            (
                rate_bps(u.read_bytes, elapsed),
                rate_bps(u.written_bytes, elapsed),
            )
        };
        Some(DiskStat {
            used: d.total_space().saturating_sub(d.available_space()),
            total: d.total_space(),
            read_bps,
            write_bps,
        })
    }
}

/// Everything the 1 Hz loop keeps between samples.
struct Sources {
    sys: System,
    net: NetSampler,
    disk: DiskSampler,
    gpu: Throttle<Option<f32>>,
    disk_t: Throttle<Option<DiskStat>>,
    battery: Throttle<Option<BatteryStat>>,
}

impl Sources {
    fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_cpu_usage(); // baseline for the first delta
        let _ = platform::current().gpu_usage(); // prime the GPU rate counter
        Self {
            sys,
            net: NetSampler::new(),
            disk: DiskSampler::new(),
            gpu: Throttle::new(GPU_INTERVAL),
            disk_t: Throttle::new(DISK_INTERVAL),
            battery: Throttle::new(BATTERY_INTERVAL),
        }
    }

    fn sample(&mut self) -> SystemSample {
        let now = Instant::now();
        let gpu = self.gpu.get(now, || platform::current().gpu_usage().ok());
        let net = self.net.sample(now);
        let disk = {
            let d = &mut self.disk;
            self.disk_t.get(now, || d.sample(now))
        };
        let battery = self
            .battery
            .get(now, || platform::current().battery().ok().flatten());
        sample(&mut self.sys, gpu, net, disk, battery)
    }
}

fn sample(
    sys: &mut System,
    gpu: Option<f32>,
    net: Option<NetRate>,
    disk: Option<DiskStat>,
    battery: Option<BatteryStat>,
) -> SystemSample {
    sys.refresh_cpu_usage();
    sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    SystemSample {
        t: chrono::Utc::now().timestamp_millis(),
        cpu: sys.global_cpu_usage().clamp(0.0, 100.0),
        per_core: sys
            .cpus()
            .iter()
            .map(|c| c.cpu_usage().clamp(0.0, 100.0))
            .collect(),
        mem_used: sys.used_memory(),
        mem_total: sys.total_memory(),
        gpu,
        net,
        disk,
        battery,
    }
}

fn spawn_sampler(app: AppHandle) -> Option<Sender<()>> {
    let (tx, rx) = mpsc::channel::<()>();
    let res = std::thread::Builder::new()
        .name("system-sampler".into())
        .spawn(move || {
            tracing::debug!("system sampler started");
            let mut src = Sources::new();
            // Wakes every second; a disconnect (sender dropped) ends the loop at once.
            while let Err(RecvTimeoutError::Timeout) = rx.recv_timeout(SAMPLE_INTERVAL) {
                let _ = app.emit(EVENT_SAMPLE, src.sample());
            }
            // Close the PDH query so a later restart doesn't average over the idle gap.
            platform::current().gpu_release();
            tracing::debug!("system sampler stopped");
        });
    match res {
        Ok(_) => Some(tx),
        Err(e) => {
            tracing::warn!("cannot start system sampler: {e}");
            None
        }
    }
}

impl Sampler {
    /// Drops every deck subscription. Called when the webview (re)loads: a reload never runs
    /// the widgets' cleanup, so without this the count would leak and the 1 Hz thread run
    /// forever. LAN subscribers ([`Owner::Remote`]) keep the sampler running.
    pub fn reset(&self) {
        let n = self.0.reset();
        if n > 0 {
            tracing::debug!(subscribers = n, "page load: resetting system sampler");
        }
    }

    /// Adds a subscriber; the sampler thread starts on the first one.
    pub fn subscribe(&self, app: AppHandle, owner: Owner) {
        self.0.subscribe_as(owner, || spawn_sampler(app));
    }

    /// Removes a subscriber; the last one disconnects the channel → thread exits at once.
    pub fn unsubscribe(&self, owner: Owner) {
        self.0.unsubscribe_as(owner);
    }
}

#[tauri::command]
pub async fn system_subscribe(app: AppHandle, sampler: State<'_, Sampler>) -> Result<(), String> {
    sampler.subscribe(app, Owner::Deck);
    Ok(())
}

#[tauri::command]
pub async fn system_unsubscribe(sampler: State<'_, Sampler>) -> Result<(), String> {
    sampler.unsubscribe(Owner::Deck);
    Ok(())
}

static INFO: OnceLock<SystemInfo> = OnceLock::new();

#[tauri::command]
pub async fn system_info() -> Result<SystemInfo, String> {
    if let Some(info) = INFO.get() {
        return Ok(info.clone());
    }
    let info = tauri::async_runtime::spawn_blocking(|| {
        let mut sys = System::new();
        sys.refresh_cpu_list(CpuRefreshKind::nothing());
        sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        let cpu_name = sys
            .cpus()
            .first()
            .map(|c| c.brand().trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Unknown CPU".into());
        SystemInfo {
            cpu_name,
            cores: sys.cpus().len(),
            gpu_name: platform::current().gpu_name().ok(),
            mem_total: sys.total_memory(),
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(INFO.get_or_init(|| info).clone())
}

/// Sums same-name processes (e.g. many `chrome.exe`) and returns the top `n` by CPU.
/// `cpu` is normalised to 0–100 of the whole machine.
pub fn top_processes(
    raw: impl IntoIterator<Item = (String, f32, u64)>,
    cores: usize,
    n: usize,
) -> Vec<ProcessInfo> {
    let cores = cores.max(1) as f32;
    let mut by_name: HashMap<String, ProcessInfo> = HashMap::new();
    for (name, cpu, memory) in raw {
        let e = by_name.entry(name.clone()).or_insert(ProcessInfo {
            name,
            cpu: 0.0,
            memory: 0,
        });
        e.cpu += cpu / cores;
        e.memory += memory;
    }
    let mut list: Vec<ProcessInfo> = by_name.into_values().collect();
    for p in &mut list {
        p.cpu = p.cpu.clamp(0.0, 100.0);
    }
    list.sort_by(|a, b| {
        b.cpu
            .total_cmp(&a.cpu)
            .then(b.memory.cmp(&a.memory))
            .then(a.name.cmp(&b.name))
    });
    list.truncate(n);
    list
}

#[tauri::command]
pub async fn system_top_processes() -> Result<Vec<ProcessInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut sys = System::new();
        sys.refresh_cpu_list(CpuRefreshKind::nothing());
        let kind = ProcessRefreshKind::nothing().with_cpu().with_memory();
        // CPU% is a delta, so refresh twice; on demand only, nothing is kept afterwards.
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
        std::thread::sleep(MINIMUM_CPU_UPDATE_INTERVAL.max(Duration::from_millis(300)));
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
        let raw = sys
            .processes()
            .iter()
            .filter(|(pid, _)| pid.as_u32() != 0) // Windows "System Idle Process"
            .map(|(_, p)| {
                (
                    p.name().to_string_lossy().into_owned(),
                    p.cpu_usage(),
                    p.memory(),
                )
            });
        top_processes(raw, sys.cpus().len(), TOP_N)
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn top_processes_aggregates_and_normalises() {
        let raw = vec![
            ("chrome".to_string(), 80.0, 100),
            ("chrome".to_string(), 40.0, 50),
            ("code".to_string(), 100.0, 10),
            ("idle".to_string(), 0.0, 1),
        ];
        let top = top_processes(raw, 4, 2);
        assert_eq!(top.len(), 2);
        assert_eq!(top[0].name, "chrome");
        assert!((top[0].cpu - 30.0).abs() < 1e-4);
        assert_eq!(top[0].memory, 150);
        assert_eq!(top[1].name, "code");
    }

    #[test]
    fn throttle_reads_at_most_every_interval() {
        let mut t = Throttle::new(Duration::from_secs(3));
        let start = Instant::now();
        let mut reads = 0;
        let mut at = |secs: u64, v: Option<f32>, t: &mut Throttle<Option<f32>>| {
            t.get(start + Duration::from_secs(secs), || {
                reads += 1;
                v
            })
        };
        assert_eq!(at(0, Some(10.0), &mut t), Some(10.0));
        assert_eq!(at(1, Some(20.0), &mut t), Some(10.0), "reused");
        assert_eq!(at(2, Some(30.0), &mut t), Some(10.0), "reused");
        assert_eq!(at(3, Some(40.0), &mut t), Some(40.0), "refreshed after 3 s");
        assert_eq!(at(4, None, &mut t), Some(40.0));
        assert_eq!(at(6, None, &mut t), None, "a None read is cached too");
        assert_eq!(reads, 3);
    }

    #[test]
    fn throttle_is_generic_over_value_and_interval() {
        let mut t = Throttle::new(Duration::from_secs(30));
        let start = Instant::now();
        assert_eq!(t.get(start, || "a".to_string()), "a");
        assert_eq!(
            t.get(start + Duration::from_secs(29), || "b".to_string()),
            "a"
        );
        assert_eq!(
            t.get(start + Duration::from_secs(30), || "c".to_string()),
            "c"
        );
    }

    #[test]
    fn rate_is_bytes_over_elapsed() {
        assert_eq!(rate_bps(1000, Duration::from_secs(1)), 1000);
        assert_eq!(rate_bps(1000, Duration::from_millis(500)), 2000);
        assert_eq!(rate_bps(5000, Duration::from_secs(5)), 1000);
        assert_eq!(rate_bps(10, Duration::ZERO), 0);
    }

    #[test]
    fn net_rate_sums_non_loopback_deltas() {
        let prev: HashMap<String, (u64, u64)> = [
            ("eth0".to_string(), (1000, 500)),
            ("wlan0".to_string(), (0, 0)),
            ("lo".to_string(), (0, 0)),
        ]
        .into();
        let cur = [
            ("eth0", 3000, 700),
            ("wlan0", 500, 100),
            ("lo", 999_999, 999_999),
            ("new0", 123_456, 123_456), // not in prev: skipped
        ];
        let r = net_rate(&prev, cur, Duration::from_secs(2)).unwrap();
        assert_eq!(
            r,
            NetRate {
                rx_bps: 1250,
                tx_bps: 150
            }
        );
    }

    #[test]
    fn net_rate_handles_counter_reset_and_no_interfaces() {
        let prev: HashMap<String, (u64, u64)> = [("eth0".to_string(), (500, 500))].into();
        let r = net_rate(&prev, [("eth0", 10, 10)], Duration::from_secs(1)).unwrap();
        assert_eq!(
            r,
            NetRate {
                rx_bps: 0,
                tx_bps: 0
            }
        );
        assert_eq!(
            net_rate(&prev, [("lo", 1, 1)], Duration::from_secs(1)),
            None
        );
        assert_eq!(net_rate(&prev, [], Duration::from_secs(1)), None);
    }

    #[test]
    fn virtual_interfaces() {
        for n in [
            "vEthernet (WSL)",
            "vethernet (Default Switch)",
            "docker0",
            "br-1a2b3c",
            "veth12ab",
            "virbr0",
            "vmnet8",
            "vboxnet0",
            "tun0",
            "tap0",
            "wg0",
            "utun3",
            "ztabcdef",
            "tailscale0",
            "Ethernet 2 (Hyper-V Virtual)",
            "VMware Network Adapter VMnet1",
            "VirtualBox Host-Only Network",
            "Local Area Connection* WSL",
            "TAP-Windows Adapter V9",
            "WireGuard Tunnel",
            "Tailscale",
            "ZeroTier One",
            "Loopback Pseudo-Interface 1",
            "Npcap Loopback Adapter",
        ] {
            assert!(is_virtual_iface(n), "{n}");
        }
        for n in [
            "eth0", "enp3s0", "wlan0", "wlp2s0", "Ethernet", "Wi-Fi", "en0",
        ] {
            assert!(!is_virtual_iface(n), "{n}");
        }
    }

    #[test]
    fn net_rate_skips_virtual_interfaces() {
        let prev: HashMap<String, (u64, u64)> = [
            ("eth0".to_string(), (0, 0)),
            ("docker0".to_string(), (0, 0)),
        ]
        .into();
        let r = net_rate(
            &prev,
            [("eth0", 100, 50), ("docker0", 100, 50)],
            Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(
            r,
            NetRate {
                rx_bps: 100,
                tx_bps: 50
            }
        );
    }

    #[test]
    fn loopback_names() {
        assert!(is_loopback("lo"));
        assert!(is_loopback("Loopback Pseudo-Interface 1"));
        assert!(!is_loopback("eth0"));
        assert!(!is_loopback("Wi-Fi"));
    }

    #[test]
    fn system_mount_matching() {
        assert!(is_system_mount(Path::new("C:\\"), "C:\\"));
        assert!(is_system_mount(Path::new("c:\\"), "C:\\"));
        assert!(!is_system_mount(Path::new("D:\\"), "C:\\"));
        assert!(is_system_mount(Path::new("/"), "/"));
        assert!(!is_system_mount(Path::new("/home"), "/"));
    }

    #[test]
    fn sample_is_camel_case() {
        let mut sys = System::new();
        let net = Some(NetRate {
            rx_bps: 1,
            tx_bps: 2,
        });
        let disk = Some(DiskStat {
            used: 1,
            total: 2,
            read_bps: 3,
            write_bps: 4,
        });
        let battery = Some(BatteryStat {
            percent: 50.0,
            charging: true,
            seconds_left: Some(60),
            on_ac: true,
        });
        let v = serde_json::to_value(sample(&mut sys, Some(1.0), net, disk, battery)).unwrap();
        for k in [
            "t", "cpu", "perCore", "memUsed", "memTotal", "gpu", "net", "disk", "battery",
        ] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["net"], serde_json::json!({"rxBps": 1, "txBps": 2}));
        assert_eq!(
            v["disk"],
            serde_json::json!({"used": 1, "total": 2, "readBps": 3, "writeBps": 4})
        );
        assert_eq!(
            v["battery"],
            serde_json::json!({"percent": 50.0, "charging": true, "secondsLeft": 60, "onAc": true})
        );
        let empty = serde_json::to_value(sample(&mut sys, None, None, None, None)).unwrap();
        for k in ["gpu", "net", "disk", "battery"] {
            assert!(empty[k].is_null(), "{k}");
        }
    }
}
