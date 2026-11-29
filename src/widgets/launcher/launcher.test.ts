import { describe, expect, it } from 'vitest';
import {
	addRow,
	shortenTarget,
	KIND_GLYPH,
	canAdd,
	emptyRow,
	errorCode,
	errorKey,
	firstInvalid,
	fromItems,
	gridShape,
	hiddenCount,
	ICON_CHOICES,
	KINDS,
	FILE_EXTENSIONS,
	hasDriveLetter,
	isBlockedType,
	isNetworkPath,
	isHttpUrl,
	labelFromPath,
	MAX_ITEMS,
	moveRow,
	removeRow,
	sameAsSaved,
	slotCount,
	toPayload,
	validateRow,
	visibleItems,
	type Draft
} from './logic';
import { ICONS } from '#lib/ui/icons.ts';
import en from '../../i18n/en.json';
import tr from '../../i18n/tr.json';
import manifest from './manifest.json';

const row = (label: string, kind: Draft['kind'] = 'app', target = 'C:/x/app.exe'): Draft => ({ ...emptyRow(), label, kind, target });

describe('manifest', () => {
	it('matches DESIGN §5.14', () => {
		expect(manifest.sizes).toEqual(['2x1', '2x2', '4x2']);
		expect(manifest.defaultSize).toBe('2x2');
		expect(manifest.multiInstance).toBe(true);
		expect(manifest.capabilities).toEqual(['launcher']);
	});
	it('every offered icon exists in the icon set', () => {
		for (const name of ICON_CHOICES) expect(Object.hasOwn(ICONS, name)).toBe(true);
	});
});

describe('slots per size', () => {
	it('2 / 4 / 8 buttons', () => {
		expect(slotCount('2x1')).toBe(2);
		expect(slotCount('2x2')).toBe(4);
		expect(slotCount('4x2')).toBe(8);
		expect(slotCount('4x4')).toBe(0);
	});
	it('grid shape fills the slots', () => {
		for (const size of ['2x1', '2x2', '4x2']) {
			const { cols, rows } = gridShape(size);
			expect(cols * rows).toBe(slotCount(size));
		}
	});
	it('shows the first N and counts the rest', () => {
		const list = [1, 2, 3, 4, 5, 6];
		expect(visibleItems(list, '2x1')).toEqual([1, 2]);
		expect(visibleItems(list, '4x2')).toEqual(list);
		expect(hiddenCount(6, '2x2')).toBe(2);
		expect(hiddenCount(3, '2x2')).toBe(0);
	});
});

describe('error codes', () => {
	it('maps every backend code to a message in both languages', () => {
		const codes = ['unknown-workspace', 'too-many', 'bad-label', 'invalid-url', 'not-found', 'blocked-type', 'blocked-path', 'launch-failed'];
		for (const c of codes) {
			expect(errorKey(c)).toBe(c);
			expect((en.widgets.launcher.errors as Record<string, string>)[c]).toBeTruthy();
			expect((tr.widgets.launcher.errors as Record<string, string>)[c]).toBeTruthy();
		}
	});
	it('finds a code inside an Error or wrapped text; unknown becomes generic', () => {
		expect(errorCode(new Error('launcher_save: blocked-type'))).toBe('blocked-type');
		expect(errorCode({ message: 'not-found' })).toBe('not-found');
		expect(errorKey('boom')).toBe('generic');
		expect(errorKey(undefined)).toBe('generic');
	});
});

describe('UI hints mirror the backend rules', () => {
	it('accepts only http(s) URLs with a host', () => {
		expect(isHttpUrl('https://example.com/a?b=1')).toBe(true);
		expect(isHttpUrl(' http://localhost:8080 ')).toBe(true);
		expect(isHttpUrl('ftp://example.com')).toBe(false);
		expect(isHttpUrl('javascript:alert(1)')).toBe(false);
		expect(isHttpUrl('example.com')).toBe(false);
	});
	it('rejects a URL with a user name or password', () => {
		expect(isHttpUrl('https://user:pw@example.com')).toBe(false);
		expect(isHttpUrl('https://user@example.com')).toBe(false);
	});
	it('files must be on the allowlist; apps must not be scripts or installers', () => {
		expect(FILE_EXTENSIONS).toHaveLength(14 + 9 + 12);
		for (const ext of ['doc', 'xls', 'ppt', 'rtf']) expect(FILE_EXTENSIONS).not.toContain(ext);
		for (const ext of ['pdf', 'docx', 'png', 'heic', 'mp3', 'mkv']) expect(FILE_EXTENSIONS).toContain(ext);
		expect(isBlockedType('C:/docs/report.PDF', 'file')).toBe(false);
		expect(isBlockedType('C:/docs/setup.exe', 'file')).toBe(true);
		expect(isBlockedType('C:/docs/run.bat', 'file')).toBe(true);
		expect(isBlockedType('C:/docs/noext', 'file')).toBe(true);
		expect(isBlockedType('C:/Program Files/App/app.exe', 'app')).toBe(false);
		expect(isBlockedType('C:/tools/run.BAT', 'app')).toBe(true);
		expect(isBlockedType('C:/dir.bat', 'folder')).toBe(false);
	});
	it('detects network paths and drive letters', () => {
		expect(isNetworkPath('\\\\server\\share\\a.pdf')).toBe(true);
		expect(isNetworkPath('//server/share')).toBe(true);
		expect(isNetworkPath('C:/a')).toBe(false);
		expect(hasDriveLetter('C:\\a')).toBe(true);
		expect(hasDriveLetter('/home/a')).toBe(false);
	});
	it('validates a row', () => {
		expect(validateRow(row('Browser', 'url', 'https://a.b'))).toBeNull();
		expect(validateRow(row('  '))).toBe('bad-label');
		expect(validateRow(row('x'.repeat(41)))).toBe('bad-label');
		expect(validateRow(row('Site', 'url', 'nope'))).toBe('invalid-url');
		expect(validateRow(row('Site', 'url', 'https://u:p@a.b'))).toBe('invalid-url');
		expect(validateRow(row('Dir', 'folder', ''))).toBe('not-found');
		expect(validateRow(row('Run', 'file', 'C:/a/b.ps1'), true)).toBe('blocked-type');
		expect(validateRow(row('Doc', 'file', 'C:/a/b.pdf'), true)).toBeNull();
		expect(validateRow(row('Dir', 'folder', 'C:/a/b.bat'), true)).toBeNull();
		expect(validateRow(row('Net', 'folder', '//srv/share'), false)).toBe('blocked-path');
		expect(validateRow(row('Net', 'app', '\\\\srv\\x.exe'), true)).toBe('blocked-path');
		expect(validateRow(row('Rel', 'app', 'tools/app.exe'), true)).toBe('blocked-path');
		expect(validateRow(row('Posix', 'app', '/usr/bin/app'), false)).toBeNull();
	});
	it('finds the first invalid row', () => {
		expect(firstInvalid([row('A'), row('B', 'url', 'x'), row('')])).toEqual({ index: 1, code: 'invalid-url' });
		expect(firstInvalid([row('A')])).toBeNull();
	});
	it('suggests a label from a picked path', () => {
		expect(labelFromPath('C:\\Apps\\Notepad.exe')).toBe('Notepad');
		expect(labelFromPath('/home/me/Documents/')).toBe('Documents');
	});
});

describe('editor list ops', () => {
	it('adds up to the maximum', () => {
		let rows: Draft[] = [];
		for (let i = 0; i < MAX_ITEMS + 3; i++) rows = addRow(rows);
		expect(rows).toHaveLength(MAX_ITEMS);
		expect(canAdd(rows)).toBe(false);
		expect(new Set(rows.map((r) => r.key)).size).toBe(MAX_ITEMS);
	});
	it('moves a row and ignores out-of-range moves', () => {
		const [a, b, c] = [row('A'), row('B'), row('C')];
		expect(moveRow([a, b, c], 0, 1).map((r) => r.label)).toEqual(['B', 'A', 'C']);
		expect(moveRow([a, b, c], 2, -1).map((r) => r.label)).toEqual(['A', 'C', 'B']);
		expect(moveRow([a, b, c], 0, -1).map((r) => r.label)).toEqual(['A', 'B', 'C']);
		expect(moveRow([a, b, c], 2, 1).map((r) => r.label)).toEqual(['A', 'B', 'C']);
	});
	it('deletes a row', () => {
		const [a, b, c] = [row('A'), row('B'), row('C')];
		expect(removeRow([a, b, c], 1).map((r) => r.label)).toEqual(['A', 'C']);
	});
	it('builds the save payload: trimmed, icon only when chosen', () => {
		const r = { ...row('  Docs ', 'folder', ' C:/d '), icon: 'file' };
		expect(toPayload([r, row('B')])).toEqual([
			{ label: 'Docs', kind: 'folder', target: 'C:/d', icon: 'file' },
			{ label: 'B', kind: 'app', target: 'C:/x/app.exe' }
		]);
	});
	it('detects unsaved changes', () => {
		const saved = fromItems([{ label: 'A', kind: 'app', target: 'C:/a.exe', icon: null }]);
		expect(sameAsSaved(fromItems([{ label: 'A', kind: 'app', target: 'C:/a.exe', icon: null }]), saved)).toBe(true);
		expect(sameAsSaved([{ ...saved[0], label: 'B' }], saved)).toBe(false);
		expect(sameAsSaved([], saved)).toBe(false);
	});
});

describe('shortenTarget', () => {
	it('keeps short targets and strips the scheme of web addresses', () => {
		expect(shortenTarget('C:/a/b.exe')).toBe('C:/a/b.exe');
		expect(shortenTarget('https://example.com/')).toBe('example.com');
		expect(shortenTarget('http://example.com/path')).toBe('example.com/path');
		expect(shortenTarget('  ')).toBe('');
	});
	it('cuts long paths in the middle and keeps the file name', () => {
		const out = shortenTarget('C:/Program Files/Some Vendor/Some Product/bin/Notepad.exe', 30);
		expect([...out].length).toBeLessThanOrEqual(30);
		expect(out.startsWith('C:/Program')).toBe(true);
		expect(out.endsWith('/Notepad.exe')).toBe(true);
		expect(out).toContain('…');
	});
	it('cuts a long host or file name without a usable name part', () => {
		const out = shortenTarget('https://' + 'a'.repeat(30) + '.example.com/' + 'b'.repeat(60), 30);
		expect([...out].length).toBeLessThanOrEqual(30);
		expect(out).toContain('…');
	});
	it('has a glyph for every kind', () => {
		for (const k of KINDS) expect(KIND_GLYPH[k]).toBeTruthy();
	});
});
