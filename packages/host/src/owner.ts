// One owning process per store (ported from Durable Kit, where it proved itself): an exclusive lock directory
// holding the owner's pid. A live owner is never taken over; a lock left by a dead process is.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class OwnerConflict extends Error {}

/** Take ownership of `dir` (created if needed); returns the release function. */
export function acquireOwner(dir: string): () => void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lock = join(dir, "owner.lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			mkdirSync(lock, { mode: 0o700 });
			writeFileSync(join(lock, "pid"), String(process.pid), { mode: 0o600 });
			return () => rmSync(lock, { recursive: true, force: true });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			let pid = 0;
			try {
				pid = Number(readFileSync(join(lock, "pid"), "utf8"));
			} catch {
				// being written by its owner
			}
			let alive = pid > 0;
			if (alive) {
				try {
					process.kill(pid, 0);
				} catch {
					alive = false;
				}
			}
			if (alive || attempt > 0)
				throw new OwnerConflict(`store ${dir} is owned by process ${pid || "unknown"}`);
			rmSync(lock, { recursive: true, force: true }); // stale lock of a dead process
		}
	}
	throw new OwnerConflict(`store ${dir} is owned`);
}
