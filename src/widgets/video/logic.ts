/** Video widget logic: turns a pasted address into something safe to embed. Pure, tested. */

export type VideoKind = 'youtube' | 'vimeo' | 'file';
export type VideoError = 'empty' | 'unsupported' | 'insecure';
export type ParsedVideo = { kind: VideoKind; src: string } | { error: VideoError };

const YOUTUBE_HOSTS = new Set([
	'youtube.com',
	'www.youtube.com',
	'm.youtube.com',
	'music.youtube.com',
	'youtu.be',
	'youtube-nocookie.com',
	'www.youtube-nocookie.com'
]);
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);
const FILE_EXTENSIONS = ['.mp4', '.webm', '.ogv', '.m4v'];
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** Longest start offset we pass on (7 days). */
const MAX_START = 604800;

/** `90`, `90s`, `1m30`, `1m30s`, `1h2m3s`, `1:30`, `1:02:03` to seconds; null when none of those or out of range. */
export function parseStartTime(raw: string | null): number | null {
	if (!raw) return null;
	let secs: number;
	const colon = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/.exec(raw);
	if (colon) {
		secs = colon[3] === undefined ? Number(colon[1]) * 60 + Number(colon[2]) : Number(colon[1]) * 3600 + Number(colon[2]) * 60 + Number(colon[3]);
	} else if (/^\d+$/.test(raw)) {
		secs = Number(raw);
	} else {
		const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(raw);
		if (!m || (!m[1] && !m[2] && !m[3])) return null;
		secs = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
	}
	return Number.isSafeInteger(secs) && secs <= MAX_START ? secs : null;
}

function youtubeId(u: URL): string | null {
	const parts = u.pathname.split('/').filter(Boolean);
	let id: string | undefined;
	if (u.hostname === 'youtu.be') id = parts.length === 1 ? parts[0] : undefined;
	else if (parts.length === 1 && parts[0] === 'watch') id = u.searchParams.get('v') ?? undefined;
	else if (parts.length === 2 && ['shorts', 'live', 'embed'].includes(parts[0])) id = parts[1];
	return id && YOUTUBE_ID.test(id) ? id : null;
}

function vimeoParts(u: URL): { id: string; hash: string | null } | null {
	const parts = u.pathname.split('/').filter(Boolean);
	if (u.hostname === 'player.vimeo.com') {
		if (parts.length !== 2 || parts[0] !== 'video' || !/^\d+$/.test(parts[1])) return null;
		const h = u.searchParams.get('h');
		return { id: parts[1], hash: h && /^[A-Za-z0-9]+$/.test(h) ? h : null };
	}
	if (parts.length < 1 || parts.length > 2 || !/^\d+$/.test(parts[0])) return null;
	if (parts[1] !== undefined && !/^[A-Za-z0-9]+$/.test(parts[1])) return null;
	return { id: parts[0], hash: parts[1] ?? null };
}

/** Parses what the user pasted. Never throws. `src` carries no autoplay; add it with `playerSrc`. */
export function parseVideoUrl(input: string): ParsedVideo {
	// Settings can arrive from a LAN `workspace_save`, so the type is not guaranteed.
	if (typeof input !== 'string') return { error: 'unsupported' };
	const text = input.trim();
	if (!text) return { error: 'empty' };
	// `//host/x`, `\\host\x` and any non-ASCII host (fullwidth or IDN look-alikes) are not video addresses.
	if (/^[/\\]/.test(text) || /[^\x00-\x7f]/.test(/^(?:[a-z][a-z0-9+.-]*:)?[/\\]*([^/\\?#]*)/i.exec(text)?.[1] ?? '')) {
		return { error: 'unsupported' };
	}
	let candidate = text;
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
		// `javascript:`, `data:`, `about:` and friends have no `//`; only `host:port` may get https.
		if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(text)) return { error: 'unsupported' };
		candidate = `https://${text}`;
	}
	let u: URL;
	try {
		u = new URL(candidate);
	} catch {
		return { error: 'unsupported' };
	}
	if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '' || u.hostname === '') {
		return { error: 'unsupported' };
	}

	const embedHost = YOUTUBE_HOSTS.has(u.hostname) || VIMEO_HOSTS.has(u.hostname);
	if (embedHost && u.port !== '') return { error: 'unsupported' };

	if (YOUTUBE_HOSTS.has(u.hostname)) {
		const id = youtubeId(u);
		if (!id) return { error: 'unsupported' };
		const hashT = /^#t=(.+)$/.exec(u.hash)?.[1] ?? null;
		const start = parseStartTime(u.searchParams.get('t') ?? u.searchParams.get('start') ?? hashT);
		const startPart = start ? `&start=${start}` : '';
		return { kind: 'youtube', src: `https://www.youtube-nocookie.com/embed/${id}?playsinline=1&rel=0${startPart}` };
	}

	if (VIMEO_HOSTS.has(u.hostname)) {
		const v = vimeoParts(u);
		if (!v) return { error: 'unsupported' };
		const frag = /^#t=[0-9hms]+$/.test(u.hash) ? u.hash : '';
		return { kind: 'vimeo', src: `https://player.vimeo.com/video/${v.id}${v.hash ? `?h=${v.hash}` : ''}${frag}` };
	}

	const path = u.pathname.toLowerCase();
	if (FILE_EXTENSIONS.some((ext) => path.endsWith(ext))) {
		return u.protocol === 'https:' ? { kind: 'file', src: u.href } : { error: 'insecure' };
	}
	return { error: 'unsupported' };
}

/** The `src` for the player; embeds get `autoplay=1` (files autoplay through the element attribute instead). */
export function playerSrc(video: { kind: VideoKind; src: string }, autoplay: boolean): string {
	if (!autoplay || video.kind === 'file') return video.src;
	const hashAt = video.src.indexOf('#');
	const base = hashAt === -1 ? video.src : video.src.slice(0, hashAt);
	const frag = hashAt === -1 ? '' : video.src.slice(hashAt);
	return `${base}${base.includes('?') ? '&' : '?'}autoplay=1${frag}`;
}
