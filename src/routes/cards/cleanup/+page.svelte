<script lang="ts">
	import { resolve } from '$app/paths';
	import { session } from '$lib/storage/session';
	import { lookUpAll, type Part } from '$lib/analyzer/lookup';
	import {
		COMMON_WORDS,
		UNSTABLE_DAYS,
		isEntry,
		isRare,
		propose,
		rarestFirst,
		type CleanupWord,
		type Proposal
	} from '$lib/domain/cleanup';
	import type { CardSentence } from '$lib/storage/repository';
	import { readNewCards } from '$lib/ui/new-cards';
	import ErrorNotice from '$lib/ui/ErrorNotice.svelte';

	/**
	 * Clean up cards (#59): the 2026-11-12 hand cleanup, made repeatable. Rare active words are
	 * proposed for retiring or ignoring (domain/cleanup.ts); nothing is written until Apply, and
	 * Undo makes the words active again.
	 */
	interface Row {
		word: CleanupWord;
		proposal: Proposal;
		parts: Part[];
		ticked: boolean;
		/** Its card's sentence, once tapped open. */
		line?: CardSentence | null;
	}

	let rows = $state<Row[] | null>(null);
	let due = $state<number | null>(null);
	let problem = $state<unknown>(null);
	let busy = $state(false);
	let applied = $state<{
		retired: number;
		ignored: number;
		dueBefore: number | null;
		ids: number[];
	} | null>(null);

	const cap = readNewCards();
	const section = (proposal: Proposal) => (rows ?? []).filter((r) => r.proposal === proposal);
	const toRetire = $derived((rows ?? []).filter((r) => r.ticked && r.proposal === 'retire'));
	const toIgnore = $derived((rows ?? []).filter((r) => r.ticked && r.proposal !== 'retire'));

	$effect(() => {
		void load();
	});

	async function load() {
		problem = null;
		try {
			const { repository } = await session();
			const [words, today] = await Promise.all([
				repository.cleanupWords(),
				repository.cardsToday(cap)
			]);
			const rare = words.filter(isRare).sort(rarestFirst);
			const parts = await lookUpAll(rare.map((w) => w.form));
			due = today.counts.due;
			rows = rare.map((word, i) => {
				const proposal = propose(word, parts[i]);
				return { word, proposal, parts: parts[i], ticked: proposal !== 'judge' };
			});
		} catch (error) {
			problem = error;
		}
	}

	const days = (stability: number) =>
		stability < 10 ? stability.toFixed(1) : String(Math.round(stability));

	/** Pinyin and first meaning; a word the dictionary lacks, piece by piece. */
	function gloss(row: Row): string {
		const first = (part: Part) =>
			`${part.entries[0]?.pinyin ?? ''} ${part.entries[0]?.meaning.split(/;\s*/)[0] ?? ''}`.trim();
		if (isEntry(row.word.form, row.parts)) return first(row.parts[0]);
		return row.parts.map((part) => `${part.text} ${first(part)}`).join(' + ') || '—';
	}

	async function showLine(row: Row) {
		if (row.line !== undefined) {
			row.line = undefined;
			return;
		}
		try {
			const { repository } = await session();
			row.line = (await repository.cardSentence(row.word.lexemeId)) ?? null;
		} catch (error) {
			problem = error;
		}
	}

	async function apply() {
		if (busy || toRetire.length + toIgnore.length === 0) return;
		busy = true;
		try {
			const { repository } = await session();
			const changes = [
				...toRetire.map((r) => ({ lexemeId: r.word.lexemeId, status: 'retired' as const })),
				...toIgnore.map((r) => ({ lexemeId: r.word.lexemeId, status: 'ignored' as const }))
			];
			await repository.setStatuses(changes);
			applied = {
				retired: toRetire.length,
				ignored: toIgnore.length,
				dueBefore: due,
				ids: changes.map((c) => c.lexemeId)
			};
			rows = null;
			await load();
		} catch (error) {
			problem = error;
		} finally {
			busy = false;
		}
	}

	async function undo() {
		if (busy || !applied) return;
		busy = true;
		try {
			const { repository } = await session();
			await repository.setStatuses(
				applied.ids.map((lexemeId) => ({ lexemeId, status: 'active' as const }))
			);
			applied = null;
			rows = null;
			await load();
		} catch (error) {
			problem = error;
		} finally {
			busy = false;
		}
	}
</script>

<p><a href={resolve('/cards')}>← Cards</a></p>
<h1>Clean up cards</h1>
<p class="lead">
	Active words outside the {COMMON_WORDS.toLocaleString('en')} most common. Nothing changes until Apply.
	A retired word leaves the cards but stays remembered; an ignored one is never a card or drilled. Tap
	a word to see its line.
</p>

{#if problem}<ErrorNotice error={problem} />{/if}

{#if applied}
	<p class="done" role="status">
		Retired {applied.retired}, ignored {applied.ignored}.
		{#if applied.dueBefore !== null && due !== null}Due cards: {applied.dueBefore} → {due}.{/if}
		<button class="link" onclick={undo} disabled={busy}>Undo</button>
	</p>
{/if}

{#if !rows}
	{#if !problem}<p class="muted">Finding the words…</p>{/if}
{:else}
	{#snippet list(items: Row[], verb: string)}
		<ul>
			{#each items as row (row.word.lexemeId)}
				<li>
					<label>
						<input type="checkbox" bind:checked={row.ticked} aria-label="{verb} {row.word.form}" />
					</label>
					<button class="form" lang="zh-Hans" onclick={() => showLine(row)}>{row.word.form}</button>
					<span class="gloss">{gloss(row)}</span>
					<span class="facts"
						>{days(row.word.stability)} d · {row.word.rank === undefined
							? 'unlisted'
							: `#${(row.word.rank + 1).toLocaleString('en')}`}</span
					>
					{#if row.line === null}
						<p class="line muted">No line to show.</p>
					{:else if row.line}
						<p class="line" lang="zh-Hans">
							{row.line.text.slice(0, row.line.wordFrom)}<mark
								>{row.line.text.slice(row.line.wordFrom, row.line.wordTo)}</mark
							>{row.line.text.slice(row.line.wordTo)}
							<small lang="en">{row.line.sourceTitle}</small>
						</p>
					{/if}
				</li>
			{/each}
		</ul>
	{/snippet}

	{#snippet applyBar()}
		<div class="apply">
			<button onclick={apply} disabled={busy || toRetire.length + toIgnore.length === 0}>
				Apply: retire {toRetire.length}, ignore {toIgnore.length}
			</button>
			{#if due !== null}<span class="muted">{due} due now</span>{/if}
		</div>
	{/snippet}

	{@render applyBar()}

	<section>
		<h2>Ignore: not words ({section('ignore').length})</h2>
		<p class="muted">Not in the dictionary, or a number: glued words and names.</p>
		{@render list(section('ignore'), 'Ignore')}
	</section>

	<section>
		<h2>Retire: rare and not yet stable ({section('retire').length})</h2>
		<p class="muted">Reading stability {UNSTABLE_DAYS} days or less.</p>
		{@render list(section('retire'), 'Retire')}
	</section>

	<details>
		<summary
			>The other rare active words ({section('judge').length}): tick the ones that are no words</summary
		>
		<p class="muted">
			Dictionary words more than {UNSTABLE_DAYS} days stable. A fragment that happens to be a word (楚
			from 看清楚) is only caught here. Ticked ones are ignored.
		</p>
		{@render list(section('judge'), 'Ignore')}
	</details>

	{@render applyBar()}
{/if}

<style>
	.lead {
		color: var(--muted);
	}
	h2 {
		font-size: 1.05rem;
		margin: 1.25rem 0 0.25rem;
	}
	ul {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.25rem 0.5rem;
		padding: 0.3rem 0;
		border-bottom: 1px solid var(--rule);
	}
	.form {
		all: unset;
		cursor: pointer;
		font-size: 1.2rem;
		text-decoration: underline dotted var(--muted);
	}
	.gloss {
		flex: 1;
		min-width: 8rem;
		font-size: 0.85rem;
		overflow-wrap: anywhere;
	}
	.facts {
		font-size: 0.75rem;
		color: var(--muted);
		font-variant-numeric: tabular-nums;
	}
	.line {
		flex-basis: 100%;
		margin: 0.1rem 0 0 1.6rem;
		font-size: 1rem;
	}
	.line small {
		color: var(--muted);
		margin-left: 0.4rem;
	}
	.muted {
		color: var(--muted);
		font-size: 0.85rem;
	}
	details {
		margin-top: 1.25rem;
	}
	summary {
		cursor: pointer;
		font-weight: 600;
	}
	.apply {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.6rem 0;
		margin-top: 0.75rem;
	}
	.done {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--rule);
		border-radius: 6px;
	}
	.link {
		background: none;
		border: none;
		padding: 0 0.25rem;
		min-height: 0;
		color: var(--accent);
		text-decoration: underline;
		font-size: inherit;
	}
</style>
