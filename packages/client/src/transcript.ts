import type { Entry } from "./types";

/** Entries with ids strictly between `after` and `upTo` are missing. */
export interface Gap {
	readonly kind: "gap";
	readonly after: number;
	readonly upTo: number;
}
export type TranscriptRow =
	| { readonly kind: "entry"; readonly entry: Entry }
	| Gap
	| { readonly kind: "earlier" };
/** Serializable transcript state, as kept in a cache. `null` stands for "unbounded". */
export interface TranscriptRecord {
	entries: Entry[];
	gaps: { after: number; upTo: number }[];
	/** Exclusive lower bound of the known range; null when the transcript start is known. */
	low: number | null;
	/** Inclusive upper bound of the known range: the newest entry, or a later empty window's `before`. */
	tail: number | null;
}
const NONE = Number.NEGATIVE_INFINITY;
const gapOf = (after: number, upTo: number): Gap => Object.freeze({ kind: "gap", after, upTo });
function freeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) freeze(child);
	}
	return value;
}

/**
 * Everything a client holds of one conversation: entries from views and pages, and the gaps
 * between known ranges. It follows upstream's ConversationTranscript rules: a merge only grows
 * the transcript, and ranges are never computed from entry ids beyond exclusive bounds.
 * Entries never change once committed, so they are frozen and shared, never copied.
 */
export class Transcript {
	private held: Entry[] = [];
	private ids = new Set<number>();
	private gapList: Gap[] = [];
	private started = false;
	private low = NONE;
	private tailId = NONE;
	private rows: TranscriptRow[] | undefined;

	static from(record: TranscriptRecord): Transcript {
		const t = new Transcript();
		t.started = true;
		t.held = [...record.entries].sort((a, b) => a.id - b.id).map(freeze);
		for (const e of t.held) t.ids.add(e.id);
		t.gapList = record.gaps.map((g) => gapOf(g.after, g.upTo));
		t.low = record.low ?? NONE;
		t.tailId = record.tail ?? NONE;
		return t;
	}
	toRecord(): TranscriptRecord {
		return {
			entries: this.held,
			gaps: this.gapList.map(({ after, upTo }) => ({ after, upTo })),
			low: this.low === NONE ? null : this.low,
			tail: this.tailId === NONE ? null : this.tailId,
		};
	}
	get begun(): boolean {
		return this.started;
	}
	/** Newest id the transcript reaches; attach with `from = newest + 1` to continue it. */
	get newest(): number | undefined {
		return this.tailId === NONE ? undefined : this.tailId;
	}
	/** The id below which nothing is held, when older entries may exist. */
	get earlierBound(): number | undefined {
		return this.started && this.low !== NONE ? this.low : undefined;
	}
	get entries(): readonly Entry[] {
		return this.held;
	}
	get gaps(): readonly Gap[] {
		return this.gapList;
	}
	has(id: number): boolean {
		return this.ids.has(id);
	}
	/** One value of the view: its window joins the transcript. Returns whether anything changed. */
	merge(entries: readonly Entry[], before: number | undefined): boolean {
		const hi = entries.at(-1)?.id ?? before ?? NONE;
		return this.cover(before ?? NONE, hi, entries);
	}
	/** A gap page: `known` is the exclusive bound the page continues, `max` the read's inclusive max. */
	coverAscending(known: number, max: number, items: readonly Entry[], more: boolean): boolean {
		const newest = items.at(-1);
		return this.cover(known, more && newest ? newest.id : max, items);
	}
	/** An earlier page, newest first, ending at or below the inclusive `max`. */
	coverDescending(max: number, items: readonly Entry[], more: boolean): boolean {
		const ascending = [...items].reverse();
		const oldest = ascending[0];
		return this.cover(more && oldest ? oldest.id - 1 : NONE, max, ascending);
	}
	/**
	 * Every entry with an id in (`lo`, `hi`] is known; `added` are those entries in id order.
	 * Holds new ones, shrinks gaps they fill, extends the known range, opens a gap where a range
	 * does not continue it.
	 */
	private cover(lo: number, hi: number, added: readonly Entry[]): boolean {
		const fresh = added.filter((e) => !this.ids.has(e.id)).map(freeze);
		for (const e of fresh) this.ids.add(e.id);
		const before = this.held;
		let changed = fresh.length > 0;
		if (fresh.length > 0) {
			const appended = before.length === 0 || (fresh[0] as Entry).id > (before.at(-1) as Entry).id;
			this.held = appended ? before.concat(fresh) : [...before, ...fresh].sort((a, b) => a.id - b.id);
		}
		if (!this.started || (before.length === 0 && this.gapList.length === 0 && lo >= this.tailId)) {
			// The first range, or one after an empty transcript: it is all the client knows.
			changed ||= !this.started || lo !== this.low || hi > this.tailId;
			this.started = true;
			this.low = lo;
			this.tailId = Math.max(this.tailId, hi);
		} else if (lo > this.tailId) {
			// Past the newest known id: (tail, lo] is missing. Read it as min = tail + 1, max = lo.
			this.gapList = [...this.gapList, gapOf(this.tailId, lo + 1)];
			this.tailId = hi;
			changed = true;
		} else if (hi !== NONE && hi < this.low) {
			// Below the oldest known id: what lies between is missing.
			const upTo = before.find((e) => e.id > hi)?.id ?? this.low + 1;
			this.gapList = [gapOf(hi, upTo), ...this.gapList];
			this.low = lo;
			changed = true;
		} else {
			const gaps = this.subtract(lo, hi);
			if (gaps !== this.gapList) {
				this.gapList = gaps;
				changed = true;
			}
			if (lo < this.low) {
				this.low = lo;
				changed = true;
			}
			if (hi > this.tailId) {
				this.tailId = hi;
				changed = true;
			}
		}
		if (changed) this.rows = undefined;
		return changed;
	}
	/** The gaps without (`lo`, `hi`]; the same array when none changes. */
	private subtract(lo: number, hi: number): Gap[] {
		if (hi <= lo) return this.gapList;
		let changed = false;
		const gaps: Gap[] = [];
		for (const gap of this.gapList) {
			if (hi <= gap.after || lo + 1 >= gap.upTo) {
				gaps.push(gap);
				continue;
			}
			changed = true;
			if (lo > gap.after) {
				const firstKnown = this.held.find((e) => e.id > lo)?.id ?? lo + 1;
				gaps.push(gapOf(gap.after, Math.min(gap.upTo, firstKnown)));
			}
			if (hi + 1 < gap.upTo) gaps.push(gapOf(hi, gap.upTo));
		}
		return changed ? gaps : this.gapList;
	}
	/** Rows in id order: "earlier" while the start is unknown, then entries with each gap in place. */
	get items(): readonly TranscriptRow[] {
		if (this.rows) return this.rows;
		const rows: TranscriptRow[] = this.earlierBound === undefined ? [] : [{ kind: "earlier" }];
		let next = 0;
		for (const entry of this.held) {
			while (next < this.gapList.length && (this.gapList[next] as Gap).after < entry.id)
				rows.push(this.gapList[next++] as Gap);
			rows.push({ kind: "entry", entry });
		}
		while (next < this.gapList.length) rows.push(this.gapList[next++] as Gap);
		this.rows = rows;
		return rows;
	}
}
