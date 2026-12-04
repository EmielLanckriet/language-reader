<script lang="ts">
	import type { Snippet } from 'svelte';
	import { resolve } from '$app/paths';
	import { session } from '$lib/storage/session';
	import { mediaDocuments } from '$lib/media/store';
	import type { DocumentSummary } from '$lib/storage/repository';
	import ErrorNotice from './ErrorNotice.svelte';
	import DocumentCard from './DocumentCard.svelte';
	import { describeError } from '$lib/diagnostics/describe';
	import { englishTitles, progressOf, sharesOf, thumbnailOf, type Figures } from '$lib/media/cover';
	import { episodeOf, episodeTitle, groupSeries, nextEpisode, SEEN } from '$lib/media/series';

	/** Videos or pasted texts: a video is a document with media beside it (ADR-0018). */
	let {
		kind,
		empty,
		onloaded
	}: {
		kind: 'video' | 'text';
		/** Shown when this list is empty; told whether the whole library is. */
		empty: Snippet<[boolean]>;
		onloaded?: (all: number) => void;
	} = $props();

	let documents = $state<DocumentSummary[]>([]);
	let total = $state(0);
	let loading = $state(true);
	let problem = $state<unknown>(null);
	let shares = $state<Map<number, Figures>>(new Map());
	let english = $state<Record<number, string>>({});
	let pictures = $state<Record<number, string>>({});
	let progress = $state<Map<number, number>>(new Map());

	// A series' episodes, scattered through the list by import date, are shown as one card.
	const items = $derived(
		kind === 'video'
			? groupSeries(documents)
			: documents.map((document) => ({ kind: 'document' as const, document }))
	);

	// The extras load after the list, each at its own pace: a slow one never holds the titles back.
	$effect(() => {
		const listed = documents;
		if (listed.length === 0) return;
		let stopped = false;
		let stopTitles = () => {};
		const urls: string[] = [];
		void sharesOf(listed.map((d) => d.id)).then((found) => !stopped && (shares = found));
		if (kind === 'video') {
			void progressOf(listed.map((d) => d.id)).then((found) => !stopped && (progress = found));
			void englishTitles(listed, (id, text) => {
				if (!stopped) english = { ...english, [id]: text };
			}).then((stop) => (stopped ? stop() : (stopTitles = stop)));
			void (async () => {
				for (const d of listed) {
					const picture = await thumbnailOf(d.id).catch(() => undefined);
					if (stopped) return;
					if (!picture) continue;
					const url = URL.createObjectURL(picture);
					urls.push(url);
					pictures = { ...pictures, [d.id]: url };
				}
			})();
		}
		return () => {
			stopped = true;
			stopTitles();
			for (const url of urls) URL.revokeObjectURL(url);
		};
	});

	async function load() {
		try {
			const { repository } = await session();
			// Waits for the storage lease rather than resolving empty without it: a library that
			// briefly showed nothing on every return to the foreground would look like a loss.
			const [all, videos] = await Promise.all([repository.listDocuments(), mediaDocuments()]);
			total = all.length;
			documents = all.filter((document) => videos.has(document.id) === (kind === 'video'));
			onloaded?.(total);
		} catch (error) {
			problem = error;
			try {
				await (await session()).repository.recordDiagnostic('storage', describeError(error));
			} catch {
				// The database is the thing that failed.
			}
		} finally {
			loading = false;
		}
	}

	// Read again whenever this copy gets the storage back, not only on mount: a copy that had the
	// lease taken while in the background would otherwise show what was true when it last looked.
	$effect(() => {
		let seen: string | undefined;
		let stop = () => {};
		void session().then(({ repository }) => {
			stop = repository.watch((state) => {
				if (state.kind !== 'holding' || seen === 'holding') {
					seen = state.kind;
					return;
				}
				seen = state.kind;
				void load();
			});
		});
		return () => stop();
	});
</script>

{#if problem}
	<ErrorNotice error={problem} />
{/if}
{#if loading}
	<p class="loading">Opening your library…</p>
{:else if documents.length === 0}
	{@render empty(total === 0)}
{:else}
	<ul class="library collection" class:video-collection={kind === 'video'}>
		{#each items as item (item.kind === 'series' ? `series:${item.name}` : item.document.id)}
			{#if item.kind === 'series'}
				{@const next = nextEpisode(item.episodes, progress)}
				{@const shown = next ?? item.episodes.at(-1)!}
				{@const seen = item.episodes.filter((e) => (progress.get(e.id) ?? 0) >= SEEN).length}
				<li class="series">
					<a href={resolve('/document/[id]', { id: String(shown.id) })} class="with-picture">
						<DocumentCard
							document={{ ...shown, title: item.name }}
							video
							picture={pictures[shown.id]}
							watched={progress.get(shown.id)}
							share={shares.get(shown.id)?.shares}
							understood={shares.get(shown.id)?.understood}
						/>
					</a>
					<p class="series-line">
						{next ? `Next: episode ${episodeOf(next.title)?.number}` : 'All watched'} · {seen} of
						{item.episodes.length} episodes seen
					</p>
					<details>
						<summary>All {item.episodes.length} episodes</summary>
						<ol class="episodes">
							{#each item.episodes as episode (episode.id)}
								{@const share = progress.get(episode.id) ?? 0}
								<li class:current={episode.id === next?.id}>
									<a href={resolve('/document/[id]', { id: String(episode.id) })}>
										<span class="number">{episodeOf(episode.title)?.number}</span>
										<span class="episode-title">{episodeTitle(episode.title)}</span>
										<span class="state"
											>{share >= SEEN ? '✓' : share > 0 ? `${Math.round(share * 100)}%` : ''}</span
										>
									</a>
								</li>
							{/each}
						</ol>
					</details>
				</li>
			{:else}
				{@const document = item.document}
				<li>
					<a
						href={resolve('/document/[id]', { id: String(document.id) })}
						class:with-picture={kind === 'video'}
					>
						<DocumentCard
							{document}
							video={kind === 'video'}
							picture={pictures[document.id]}
							english={english[document.id]}
							watched={progress.get(document.id)}
							share={shares.get(document.id)?.shares}
							counts={shares.get(document.id)?.counts}
							understood={shares.get(document.id)?.understood}
						/>
					</a>
				</li>
			{/if}
		{/each}
	</ul>
{/if}

<style>
	.series-line {
		margin: 0;
		padding: 0 1rem 0.5rem;
		font-size: 0.85rem;
		color: var(--muted);
	}
	details {
		border-top: 1px solid var(--rule);
	}
	summary {
		padding: 0.75rem 1rem;
		min-height: 44px;
		box-sizing: border-box;
		cursor: pointer;
		color: var(--accent);
	}
	.episodes {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.episodes li {
		border: none;
		border-top: 1px solid var(--rule);
		border-radius: 0;
	}
	.episodes a {
		display: flex;
		gap: 0.75rem;
		align-items: center;
		padding: 0.6rem 1rem;
		min-height: 44px;
		box-sizing: border-box;
	}
	.episodes .current {
		background: var(--accent-soft);
	}
	.number {
		flex: 0 0 2rem;
		font-weight: 650;
		text-align: right;
	}
	.episode-title {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: 0.85rem;
	}
	.state {
		flex: 0 0 auto;
		font-size: 0.8rem;
		color: var(--muted);
	}
</style>
