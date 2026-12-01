import { describe, expect, it } from 'vitest';
import { parseStartTime, parseVideoUrl, playerSrc } from './logic';

const ID = 'dQw4w9WgXcQ';
const yt = (extra = '') => `https://www.youtube-nocookie.com/embed/${ID}?playsinline=1&rel=0${extra}`;

describe('parseVideoUrl: youtube', () => {
	it.each([
		`https://www.youtube.com/watch?v=${ID}`,
		`https://youtube.com/watch?v=${ID}&list=PL1`,
		`https://m.youtube.com/watch?v=${ID}`,
		`https://music.youtube.com/watch?v=${ID}`,
		`https://youtu.be/${ID}`,
		`https://youtu.be/${ID}?si=abc`,
		`https://www.youtube.com/shorts/${ID}`,
		`https://www.youtube.com/live/${ID}`,
		`https://www.youtube.com/embed/${ID}`,
		`https://www.youtube-nocookie.com/embed/${ID}`,
		`http://www.youtube.com/watch?v=${ID}`,
		`www.youtube.com/watch?v=${ID}`,
		`  youtu.be/${ID}  `
	])('%s', (input) => {
		expect(parseVideoUrl(input)).toEqual({ kind: 'youtube', src: yt() });
	});

	it('reads the start time from t or start', () => {
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=90`)).toEqual({ kind: 'youtube', src: yt('&start=90') });
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=1m30s`)).toEqual({ kind: 'youtube', src: yt('&start=90') });
		expect(parseVideoUrl(`https://www.youtube.com/watch?v=${ID}&start=12`)).toEqual({ kind: 'youtube', src: yt('&start=12') });
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=0`)).toEqual({ kind: 'youtube', src: yt() });
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=junk`)).toEqual({ kind: 'youtube', src: yt() });
	});

	it('rejects bad ids and shapes', () => {
		for (const u of [
			'https://www.youtube.com/watch?v=short',
			'https://www.youtube.com/watch',
			'https://www.youtube.com/',
			'https://www.youtube.com/playlist?list=PL1',
			`https://www.youtube.com/watch/${ID}`,
			`https://www.youtube.com/shorts/${ID}/x`,
			`https://youtu.be/${ID}0`,
			`https://youtu.be/${ID}/x`
		]) {
			expect(parseVideoUrl(u), u).toEqual({ error: 'unsupported' });
		}
	});
});

describe('parseStartTime', () => {
	it.each([
		['90', 90],
		['90s', 90],
		['1m30s', 90],
		['1h2m3s', 3723],
		['2m', 120],
		['1h', 3600],
		['1m30', 90],
		['1h2m3', 3723],
		['1:30', 90],
		['1:02:03', 3723],
		['0:05', 5],
		['604800', 604800]
	])('%s', (raw, secs) => expect(parseStartTime(raw)).toBe(secs));
	it.each([[null], [''], ['m'], ['abc'], ['-5'], ['1.5'], ['30s1m'], ['1:75'], ['1:2:3:4'], [':30']])('%s is not a time', (raw) =>
		expect(parseStartTime(raw)).toBeNull()
	);
	it('rejects overflow and more than 7 days', () => {
		expect(parseStartTime('604801')).toBeNull();
		expect(parseStartTime('999999999999999999999999')).toBeNull();
		expect(parseStartTime('9007199254740993')).toBeNull();
		expect(parseStartTime('200h')).toBeNull();
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=99999999999`)).toEqual({ kind: 'youtube', src: yt() });
	});
	it('youtube links take the start from a #t= fragment and the new formats', () => {
		expect(parseVideoUrl(`https://youtu.be/${ID}#t=90`)).toEqual({ kind: 'youtube', src: yt('&start=90') });
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=1m30`)).toEqual({ kind: 'youtube', src: yt('&start=90') });
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=1:02:03`)).toEqual({ kind: 'youtube', src: yt('&start=3723') });
		expect(parseVideoUrl(`https://youtu.be/${ID}?t=5#t=90`)).toEqual({ kind: 'youtube', src: yt('&start=5') });
	});
});

describe('parseVideoUrl: odd inputs', () => {
	it('non-string input is unsupported, never a throw', () => {
		for (const v of [123, true, null, undefined, {}, [], ['https://youtu.be/x']]) {
			expect(parseVideoUrl(v as never), String(v)).toEqual({ error: 'unsupported' });
		}
	});
	it('protocol-relative and backslash forms', () => {
		expect(parseVideoUrl('//example.com/x.mp4')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('\\\\example.com\\x.mp4')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https:\\\\example.com\\x.mp4')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https:/example.com/x.mp4')).toEqual({ error: 'unsupported' });
	});
	it('ports on embed hosts', () => {
		expect(parseVideoUrl(`https://www.youtube.com:8443/watch?v=${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl(`https://youtu.be:444/${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https://vimeo.com:8080/76979871')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https://player.vimeo.com:1/video/76979871')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl(`youtube.com:8443/watch?v=${ID}`)).toEqual({ error: 'unsupported' });
	});
	it('fullwidth, IDN and trailing-dot hosts', () => {
		expect(parseVideoUrl(`https://ｙｏｕｔｕ.be/${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl(`https://www.ｙｏｕｔｕｂｅ.com/watch?v=${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https://bücher.example/x.mp4')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl(`https://youtu.be./${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl(`https://www.youtube.com./watch?v=${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https://vimeo.com./76979871')).toEqual({ error: 'unsupported' });
	});
});

describe('parseVideoUrl: vimeo', () => {
	const player = (id: string, rest = '') => `https://player.vimeo.com/video/${id}${rest}`;
	it('public, unlisted and player links', () => {
		expect(parseVideoUrl('https://vimeo.com/76979871')).toEqual({ kind: 'vimeo', src: player('76979871') });
		expect(parseVideoUrl('vimeo.com/76979871')).toEqual({ kind: 'vimeo', src: player('76979871') });
		expect(parseVideoUrl('https://vimeo.com/76979871/abc123def')).toEqual({ kind: 'vimeo', src: player('76979871', '?h=abc123def') });
		expect(parseVideoUrl('https://player.vimeo.com/video/76979871')).toEqual({ kind: 'vimeo', src: player('76979871') });
		expect(parseVideoUrl('https://player.vimeo.com/video/76979871?h=abc123')).toEqual({ kind: 'vimeo', src: player('76979871', '?h=abc123') });
	});
	it('keeps a #t= fragment and drops other fragments', () => {
		expect(parseVideoUrl('https://vimeo.com/76979871#t=1m30s')).toEqual({ kind: 'vimeo', src: player('76979871', '#t=1m30s') });
		expect(parseVideoUrl('https://vimeo.com/76979871/abc123#t=30s')).toEqual({ kind: 'vimeo', src: player('76979871', '?h=abc123#t=30s') });
		expect(parseVideoUrl('https://vimeo.com/76979871#x"onload=1')).toEqual({ kind: 'vimeo', src: player('76979871') });
	});
	it('rejects non-video pages', () => {
		for (const u of ['https://vimeo.com/', 'https://vimeo.com/channels/staffpicks', 'https://vimeo.com/user', 'https://player.vimeo.com/video/abc', 'https://vimeo.com/1/2/3']) {
			expect(parseVideoUrl(u), u).toEqual({ error: 'unsupported' });
		}
	});
});

describe('parseVideoUrl: files', () => {
	it.each(['mp4', 'webm', 'ogv', 'm4v', 'MP4', 'WebM'])('.%s over https', (ext) => {
		const url = `https://example.com/media/clip.${ext}`;
		expect(parseVideoUrl(url)).toEqual({ kind: 'file', src: url });
	});
	it('ignores the query and fragment when checking the extension', () => {
		expect(parseVideoUrl('https://cdn.example.com/a/b.mp4?token=x.y&z=1')).toEqual({
			kind: 'file',
			src: 'https://cdn.example.com/a/b.mp4?token=x.y&z=1'
		});
		expect(parseVideoUrl('https://example.com/b.webm#t=5')).toEqual({ kind: 'file', src: 'https://example.com/b.webm#t=5' });
		expect(parseVideoUrl('https://example.com/watch?file=b.mp4')).toEqual({ error: 'unsupported' });
	});
	it('scheme-less file links use https', () => {
		expect(parseVideoUrl('example.com/clip.mp4')).toEqual({ kind: 'file', src: 'https://example.com/clip.mp4' });
		expect(parseVideoUrl('example.com:8443/clip.mp4')).toEqual({ kind: 'file', src: 'https://example.com:8443/clip.mp4' });
	});
	it('http files are insecure, not unsupported', () => {
		expect(parseVideoUrl('http://example.com/clip.mp4')).toEqual({ error: 'insecure' });
		expect(parseVideoUrl('http://example.com/clip.webm?x=1')).toEqual({ error: 'insecure' });
	});
	it('other extensions are unsupported', () => {
		for (const u of ['https://example.com/clip.mkv', 'https://example.com/clip.avi', 'https://example.com/', 'https://example.com/page.html']) {
			expect(parseVideoUrl(u), u).toEqual({ error: 'unsupported' });
		}
	});
});

describe('parseVideoUrl: rejections', () => {
	it('empty', () => {
		expect(parseVideoUrl('')).toEqual({ error: 'empty' });
		expect(parseVideoUrl('   \t ')).toEqual({ error: 'empty' });
	});
	it('dangerous or foreign schemes', () => {
		for (const u of [
			'javascript:alert(1)',
			'JavaScript:alert(1)',
			'data:text/html,<script>alert(1)</script>',
			'file:///C:/clip.mp4',
			'file://server/share/clip.mp4',
			'ftp://example.com/clip.mp4',
			'blob:https://example.com/abc',
			'vbscript:msgbox(1)',
			'about:blank'
		]) {
			expect(parseVideoUrl(u), u).toEqual({ error: 'unsupported' });
		}
	});
	it('credentials', () => {
		expect(parseVideoUrl(`https://user:pw@www.youtube.com/watch?v=${ID}`)).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl('https://user@example.com/clip.mp4')).toEqual({ error: 'unsupported' });
		expect(parseVideoUrl(`https://www.youtube.com@evil.com/watch?v=${ID}`)).toEqual({ error: 'unsupported' });
	});
	it('look-alike and other hosts', () => {
		for (const u of [
			`https://youtube.com.evil.com/watch?v=${ID}`,
			`https://evilyoutube.com/watch?v=${ID}`,
			'https://notvimeo.com/123',
			'https://vimeo.com.evil.com/123',
			'https://dailymotion.com/video/x7tgad0',
			'not a url at all'
		]) {
			expect(parseVideoUrl(u), u).toEqual({ error: 'unsupported' });
		}
	});
});

describe('playerSrc', () => {
	it('adds autoplay to embeds only when asked', () => {
		const y = { kind: 'youtube' as const, src: yt('&start=5') };
		expect(playerSrc(y, false)).toBe(y.src);
		expect(playerSrc(y, true)).toBe(`${y.src}&autoplay=1`);
		const v = { kind: 'vimeo' as const, src: 'https://player.vimeo.com/video/1' };
		expect(playerSrc(v, true)).toBe('https://player.vimeo.com/video/1?autoplay=1');
		const vh = { kind: 'vimeo' as const, src: 'https://player.vimeo.com/video/1?h=abc#t=30s' };
		expect(playerSrc(vh, true)).toBe('https://player.vimeo.com/video/1?h=abc&autoplay=1#t=30s');
		const vf = { kind: 'vimeo' as const, src: 'https://player.vimeo.com/video/1#t=30s' };
		expect(playerSrc(vf, true)).toBe('https://player.vimeo.com/video/1?autoplay=1#t=30s');
		expect(playerSrc(vf, false)).toBe(vf.src);
	});
	it('leaves file links alone (the element autoplays)', () => {
		const f = { kind: 'file' as const, src: 'https://example.com/a.mp4' };
		expect(playerSrc(f, true)).toBe(f.src);
	});
});

describe('video manifest', () => {
	it('offers the near-16:9 sizes of the 8×4 grid', async () => {
		const m = (await import('./manifest.json')).default;
		expect(m.sizes).toEqual(['4x2', '6x3', '8x4']);
		expect(m.defaultSize).toBe('4x2');
	});
});
