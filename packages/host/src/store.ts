// One storage, several public Sessions, character profiles (ADR 0002). Each Session is an AgentHost over its own
// conversation with its own request ledger; the store owns the harness, the tool packs, the catalog of Sessions and
// the profiles. AgentHost.open() stays the single-Session path.
import type { Frame } from "../../client/src/index";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	type Extension,
	Harness,
	type HarnessOptions,
	type ModelRef,
} from "@earendil-works/pi-durable";
import {
	AgentHost,
	type CloseReason,
	type Connection,
	type HostOptions,
	MalformedRequest,
	openStorage,
	type Persona,
	type StorageSpec,
	type ToolPack,
	packExtension,
} from "./host";
import { Catalog, type CatalogEntry } from "./catalog";
import { conversationLedger, rootLedger } from "./ledger";
import { acquireOwner } from "./owner";

const ctx = BACKGROUND_CONTEXT;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A character on the store: its persona (name, prompt, model), prompt additions in order, and its tool packs. */
export interface Profile {
	persona: Persona;
	addenda?: readonly string[];
	/** `true` or absent: every pack; `false`: none; names: exactly these packs. */
	tools?: boolean | readonly string[];
}
/** A model profiles may use, as the application presents it. */
export interface ModelEntry {
	ref: ModelRef;
	label?: string;
	/** Where it runs, as the application describes it ("local", "remote", a host name). */
	location?: string;
}
export interface StoreOptions {
	/** Public id of the root Session (the store's first conversation). */
	session: string;
	/** The default character: the root Session and Sessions created without a profile use it. */
	profile: Profile;
	/** Further characters by id. */
	profiles?: Record<string, Profile>;
	models: Models;
	/** When given, every profile's model must be one of these. */
	catalog?: readonly ModelEntry[];
	tools?: readonly ToolPack[];
	/** See HostOptions.storage. */
	storage: StorageSpec;
	/** Directory whose owner lock the store takes; default the storage directory when `storage` is a path. */
	lock?: string;
	settings?: HarnessOptions["settings"];
	now?: () => number;
	maxAttachments?: number;
	/** Public id for a created Session from its conversation id. Default `ses_c<id>`. */
	sessionId?: (conversation: number) => string;
}
export interface SessionInfo {
	session: string;
	conversation: number;
	/** Undefined: the default character. */
	profile?: string;
	created: string;
	active: boolean;
	/** With `sessions({ preview: true })`: the first line the user wrote, for a picker. */
	firstUserLine?: string;
}
export interface StoreInfo {
	active: string;
	sessions: SessionInfo[];
	profiles: { id: string | null; name: string; model: ModelRef; tools: string[] }[];
	models: readonly ModelEntry[];
	tools: string[];
	/** Sessions in the catalog that could not be opened, with the reason. */
	unavailable: { session: string; reason: string }[];
}

async function firstUserLine(host: AgentHost): Promise<string> {
	const page = await host.conversation.entries({ order: "ascending" } as never, 20, undefined, ctx);
	for (const e of page.items as unknown as Array<{
		kind: string;
		model?: Array<{ role: string; content: unknown }>;
	}>) {
		if (e.kind !== "pi.user") continue;
		const c = e.model?.find((m) => m.role === "user")?.content;
		const text =
			typeof c === "string"
				? c
				: Array.isArray(c)
					? c.map((b: { text?: string }) => b.text ?? "").join("")
					: "";
		if (text) return text.slice(0, 120);
	}
	return "";
}

export class AgentStore {
	private hosts = new Map<string, AgentHost>();
	/** Catalog Sessions this store could not open (unknown profile, missing conversation). */
	private missing: { session: string; reason: string }[] = [];
	private releaseOwner: () => void = () => {};
	private closePromise: Promise<void> | undefined;
	private constructor(
		readonly options: StoreOptions,
		readonly harness: Harness,
		private readonly extensions: Map<string, Extension>,
		private readonly hostOptions: HostOptions,
		readonly store: string,
		private defaultProfile: Profile,
		private readonly profiles: Map<string, Profile>,
		private readonly started: ToolPack[],
	) {}

	static async open(options: StoreOptions): Promise<AgentStore> {
		if (!ID.test(options.session)) throw new Error("Invalid Session id");
		const profiles = new Map(Object.entries(options.profiles ?? {}));
		for (const id of profiles.keys()) if (!PROFILE_ID.test(id)) throw new Error(`Invalid profile id ${id}`);
		const packNames = new Set((options.tools ?? []).map((p) => p.name));
		for (const p of [options.profile, ...profiles.values()]) AgentStore.check(p, packNames, options.catalog);
		const lockDir = options.lock ?? (typeof options.storage === "string" ? options.storage : undefined);
		const release = lockDir ? acquireOwner(lockDir) : () => {};
		const registry = createRegistry();
		const extensions = new Map<string, Extension>();
		const started: ToolPack[] = [];
		let harness: Harness | undefined;
		try {
			for (const pack of options.tools ?? []) {
				await pack.setup?.();
				started.push(pack);
				const ext = packExtension(pack);
				registry.install(ext);
				extensions.set(pack.name, ext);
			}
			const storage = await openStorage(options.storage);
			harness = await Harness.open(
				storage,
				{
					models: options.models,
					registry,
					...(options.settings ? { settings: options.settings } : {}),
					...(options.now ? { now: options.now } : {}),
				},
				ctx,
			);
			const hostOptions: HostOptions = {
				session: options.session,
				persona: options.profile.persona,
				models: options.models,
				storage,
				...(options.tools ? { tools: options.tools } : {}),
				...(options.maxAttachments ? { maxAttachments: options.maxAttachments } : {}),
			};
			const marker = await AgentHost.claim(harness, rootLedger, options.session);
			const store = new AgentStore(
				options,
				harness,
				extensions,
				hostOptions,
				marker,
				options.profile,
				profiles,
				started,
			);
			const rootAgent = store.agentFor(undefined);
			const root = await harness.root(ctx, { agent: rootAgent });
			// An existing store gets this build's default character, never capabilities kept from another build.
			await root.configure(rootAgent, ctx);
			let catalog = await harness.snapshot(Catalog, ctx);
			if (!catalog?.sessions.length) {
				const entry: CatalogEntry = {
					session: options.session,
					conversation: root.id as unknown as number,
					profile: null,
					created: new Date().toISOString(),
				};
				await harness.commit(async (tx) => {
					const draft = await tx.doc(Catalog);
					draft.sessions = [entry];
					draft.active = options.session;
				}, ctx);
				catalog = { active: options.session, sessions: [entry] };
			}
			for (const entry of catalog.sessions) {
				if (entry.session === options.session) {
					store.hosts.set(
						entry.session,
						await AgentHost.start(hostOptions, harness, root, marker, entry.session, rootLedger, false),
					);
					continue;
				}
				const conversation = await harness.conversation(entry.conversation as unknown as ConversationId, ctx);
				if (!conversation) {
					store.missing.push({
						session: entry.session,
						reason: `conversation ${entry.conversation} not in the storage`,
					});
					continue;
				}
				if (entry.profile !== null && !profiles.has(entry.profile)) {
					// Never give an old conversation another character's persona: it waits until its profile is back.
					store.missing.push({
						session: entry.session,
						reason: `profile ${entry.profile} is not configured`,
					});
					continue;
				}
				await conversation.configure(store.agentFor(entry.profile ?? undefined), ctx);
				store.hosts.set(entry.session, await store.startSession(conversation, entry.session));
			}
			store.releaseOwner = release;
			harness.resume();
			return store;
		} catch (cause) {
			await harness?.close(ctx);
			for (const pack of started.reverse()) await pack.teardown?.();
			release();
			throw cause;
		}
	}

	private static check(p: Profile, packs: Set<string>, catalog?: readonly ModelEntry[]) {
		if (Array.isArray(p.tools))
			for (const t of p.tools) if (!packs.has(t)) throw new Error(`Unknown tool pack ${t}`);
		if (
			catalog &&
			!catalog.some(
				(m) => m.ref.provider === p.persona.model.provider && m.ref.modelId === p.persona.model.modelId,
			)
		)
			throw new Error(
				`Model ${p.persona.model.provider}/${p.persona.model.modelId} is not in the model catalog`,
			);
	}

	private profileFor(id: string | undefined): Profile {
		if (id === undefined) return this.defaultProfile;
		const p = this.profiles.get(id);
		if (!p) throw new Error(`Unknown profile ${id}`);
		return p;
	}

	/** The conversation agent of a profile: its model, prompt plus additions, and its packs. */
	private agentFor(id: string | undefined) {
		const p = this.profileFor(id);
		const instructions = [p.persona.prompt, ...(p.addenda ?? [])].filter((s) => s.length > 0).join("\n\n");
		const extensions =
			p.tools === true || p.tools === undefined
				? null
				: p.tools === false
					? []
					: p.tools.map((name) => {
							const ext = this.extensions.get(name);
							if (!ext) throw new Error(`Unknown tool pack ${name}`);
							return ext;
						});
		return { model: p.persona.model, instructions, extensions };
	}

	private async startSession(conversation: Conversation, session: string): Promise<AgentHost> {
		const ledger = conversationLedger(conversation.id);
		await AgentHost.claim(this.harness, ledger, session, this.store);
		return AgentHost.start(
			{ ...this.hostOptions, session },
			this.harness,
			conversation,
			this.store,
			session,
			ledger,
			false,
		);
	}

	private async catalog() {
		return (await this.harness.snapshot(Catalog, ctx)) ?? { active: this.options.session, sessions: [] };
	}

	/** Catalog Sessions that are not available, with the reason (for example a profile that is not configured). */
	unavailable(): { session: string; reason: string }[] {
		return [...this.missing];
	}

	/** The Session's host, or undefined. */
	host(session: string): AgentHost | undefined {
		return this.hosts.get(session);
	}

	/**
	 * A read-only page of one Session's transcript (undefined: the active one), without activating or changing it,
	 * for tools that look back (for example a character searching what was said earlier).
	 */
	async entries(
		session: string | undefined,
		query: Parameters<Conversation["entries"]>[0],
		limit: number,
		cursor?: Parameters<Conversation["entries"]>[2],
	): ReturnType<Conversation["entries"]> {
		const id = session ?? (await this.active());
		const host = this.hosts.get(id);
		if (!host) throw new Error(`Unknown Session ${id}`);
		return host.conversation.entries(query, limit, cursor, ctx);
	}

	async active(): Promise<string> {
		return (await this.catalog()).active;
	}

	/** The store's Sessions; with `preview`, each with the first line its user wrote (up to 120 characters). */
	async sessions(options: { preview?: boolean } = {}): Promise<SessionInfo[]> {
		const c = await this.catalog();
		const out: SessionInfo[] = [];
		for (const { profile, ...e } of c.sessions) {
			const host = this.hosts.get(e.session);
			if (!host) continue;
			out.push({
				...e,
				...(profile === null ? {} : { profile }),
				active: e.session === c.active,
				...(options.preview ? { firstUserLine: await firstUserLine(host) } : {}),
			});
		}
		return out;
	}

	/** A new Session over a new conversation for `profile` (undefined: the default character). Not activated. */
	async create(profile?: string): Promise<AgentHost> {
		this.profileFor(profile);
		const conversation = await this.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: this.agentFor(profile) },
			ctx,
		);
		const id = conversation.id as unknown as number;
		const session = (this.options.sessionId ?? ((n: number) => `ses_c${n}`))(id);
		if (!ID.test(session) || this.hosts.has(session))
			throw new Error(`Session id ${session} is invalid or taken`);
		const entry: CatalogEntry = {
			session,
			conversation: id,
			profile: profile ?? null,
			created: new Date().toISOString(),
		};
		await this.harness.commit(async (tx) => {
			(await tx.doc(Catalog)).sessions.push(entry);
		}, ctx);
		const host = await this.startSession(conversation, session);
		this.hosts.set(session, host);
		return host;
	}

	/**
	 * Make `session` the active one. Clients attached to the previously active Session learn it through their view:
	 * a passive `kit.moved` entry ({ to }), the interim the contract feedback accepts until the contract has a catalog.
	 */
	async activate(session: string): Promise<void> {
		if (!this.hosts.has(session)) throw new Error(`Unknown Session ${session}`);
		const previous = await this.active();
		if (previous === session) return;
		await this.harness.commit(async (tx) => {
			(await tx.doc(Catalog)).active = session;
		}, ctx);
		await this.hosts
			.get(previous)
			?.append({ kind: "kit.moved", data: { to: session } }, `kit.moved:${session}:${Date.now()}`);
	}

	/** The profile's definition (undefined id: the default character). */
	profile(id?: string): Profile | undefined {
		return id === undefined ? this.defaultProfile : this.profiles.get(id);
	}

	/** Add or replace a profile; its live conversations use it from their next run on. */
	async setProfile(id: string | undefined, profile: Profile): Promise<void> {
		if (id !== undefined && !PROFILE_ID.test(id)) throw new Error(`Invalid profile id ${id}`);
		AgentStore.check(profile, new Set(this.extensions.keys()), this.options.catalog);
		if (id === undefined) this.defaultProfile = profile;
		else this.profiles.set(id, profile);
		const agent = this.agentFor(id);
		for (const e of (await this.catalog()).sessions)
			if ((e.profile ?? undefined) === id)
				await this.hosts.get(e.session)?.conversation.configure(agent, ctx);
	}

	async info(): Promise<StoreInfo> {
		const describe = (id: string | null, p: Profile) => ({
			id,
			name: p.persona.name,
			model: p.persona.model,
			tools:
				p.tools === false
					? []
					: p.tools === true || p.tools === undefined
						? [...this.extensions.keys()]
						: [...p.tools],
		});
		return {
			active: await this.active(),
			sessions: await this.sessions(),
			profiles: [
				describe(null, this.defaultProfile),
				...[...this.profiles].map(([id, p]) => describe(id, p)),
			],
			models: this.options.catalog ?? [],
			tools: (this.options.tools ?? []).flatMap((p) => p.tools.map((t) => `${p.name}.${t.name}`)),
			unavailable: this.unavailable(),
		};
	}

	/** One connection for every Session of the store; frames go to the Session they name. */
	connect(emit: (frame: Frame) => void, onClose: (reason: CloseReason) => void = () => {}): Connection {
		return new StoreConnection(this, emit, onClose);
	}

	close(): Promise<void> {
		this.closePromise ??= (async () => {
			try {
				for (const host of this.hosts.values()) await host.close();
				await this.harness.close(ctx);
				for (const pack of [...this.started].reverse()) await pack.teardown?.();
			} finally {
				this.releaseOwner();
			}
		})();
		return this.closePromise;
	}

	/** @internal */
	rootHost(): AgentHost {
		const root = this.hosts.get(this.options.session);
		if (!root) throw new Error("Store has no root Session");
		return root;
	}
}

/**
 * A client connection across the store's Sessions. Frame ids are unique per connection across Sessions (a reuse closes
 * it, as the contract requires); each Session gets its own host connection; `detach`, which names no Session, goes to
 * the Session whose attachment it names.
 */
class StoreConnection implements Connection {
	private ids = new Set<string>();
	private perSession = new Map<AgentHost, Connection>();
	private attachments = new Map<string, Connection>();
	private closed = false;
	constructor(
		private readonly store: AgentStore,
		private readonly emit: (frame: Frame) => void,
		private readonly onClose: (reason: CloseReason) => void,
	) {}

	private connectionFor(host: AgentHost): Connection {
		let c = this.perSession.get(host);
		if (!c) {
			c = host.connect(
				(frame) => {
					if (frame.type === "ended") this.attachments.delete(frame.attachment as string);
					this.emit(frame);
				},
				(reason) => this.fail(reason),
			);
			this.perSession.set(host, c);
		}
		return c;
	}

	private fail(reason: CloseReason) {
		if (this.closed) return;
		this.close();
		this.onClose(reason);
	}

	async request(raw: unknown, bytes?: number): Promise<Frame> {
		if (this.closed) throw new Error("Connection closed");
		const frame = raw as Frame;
		const id =
			frame !== null && typeof frame === "object" && !Array.isArray(frame)
				? (frame as { id?: unknown }).id
				: undefined;
		if (typeof id !== "string" || !ID.test(id)) {
			this.fail("malformed");
			throw new MalformedRequest("malformed");
		}
		if (this.ids.has(id)) {
			this.fail("duplicate_id");
			throw new MalformedRequest("duplicate_id");
		}
		this.ids.add(id);
		const target =
			frame.type === "detach"
				? (this.attachments.get(frame.attachment as string) ?? this.connectionFor(this.store.rootHost()))
				: this.connectionFor(
						(typeof frame.session === "string" && this.store.host(frame.session)) || this.store.rootHost(),
					);
		const reply = await target.request(raw, bytes);
		if (reply.type === "attached") this.attachments.set(reply.attachment as string, target);
		if (reply.type === "detached") this.attachments.delete(reply.attachment as string);
		return reply;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const c of this.perSession.values()) c.close();
		this.perSession.clear();
	}
}
