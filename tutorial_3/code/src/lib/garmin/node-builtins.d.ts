// Minimal ambient declarations for Node built-ins used by the SSR ingest bridge
// (+server.ts) and Vitest specs when @types/node is not installed.
declare module 'node:fs' {
	export function existsSync(path: string): boolean;
	export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined;
	export function mkdtempSync(prefix: string): string;
	export function readFileSync(path: string, encoding: 'utf8'): string;
	export function renameSync(oldPath: string, newPath: string): void;
	export function rmSync(
		path: string,
		options?: { recursive?: boolean; force?: boolean }
	): void;
	export function writeFileSync(path: string, data: string, encoding: 'utf8'): void;
}

declare module 'node:os' {
	export function tmpdir(): string;
}

declare module 'node:path' {
	const pathApi: {
		dirname(p: string): string;
		join(...paths: string[]): string;
	};
	export default pathApi;
}

declare const process: {
	pid: number;
	env: Record<string, string | undefined>;
};
