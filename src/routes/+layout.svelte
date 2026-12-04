<script lang="ts">
	import { VERIFICATION } from '$lib/media/service-address';
	import { browser } from '$app/environment';
	import { page } from '$app/state';
	import '$lib/ui/app.css';
	import InstallOffer from '$lib/ui/InstallOffer.svelte';
	import UpdateOffer from '$lib/ui/UpdateOffer.svelte';
	import ReadOnlyNotice from '$lib/ui/ReadOnlyNotice.svelte';
	import SafeguardNotice from '$lib/ui/SafeguardNotice.svelte';
	import TabBar from '$lib/ui/TabBar.svelte';
	import { recoverUnsent } from '$lib/ui/recorder';
	import { serviceWorker } from '$lib/ui/registerServiceWorker';
	import { session } from '$lib/storage/session';
	import { sweepStaleDocuments, sweepStaleMemory } from '$lib/storage/sweep';
	import { noteUpgraded } from '$lib/storage/upgrades';
	import { activeAnalyzer } from '$lib/analyzer/active';
	import { startCopying } from '$lib/backup/scheduler';
	import { startSending } from '$lib/taal/sync';
	import { startTranscriber } from '$lib/speech/app';
	import { describeError } from '$lib/diagnostics/describe';
	import { prepareMediaFiles } from '$lib/media/files';

	let { children } = $props();

	// The library's five sections get the tab bar and Termux's status; reading a document or a
	// video does not, so nothing sits over the text or the stage.
	const tabbed = $derived(
		[
			'/',
			'/texts',
			'/cards',
			'/cards/tuning',
			'/cards/cleanup',
			'/progress',
			'/add',
			'/diagnostics'
		].includes(page.route.id ?? '')
	);

	$effect(() => {
		if (!browser) return;

		// Tells app.html's fallback that the application arrived after all. Both halves matter: the
		// flag stops the notice appearing later, and removing the element handles a start slower
		// than app.html's timer, where the notice is already visible and is now wrong.
		(window as unknown as { __booted?: boolean }).__booted = true;
		document.getElementById('not-downloaded')?.remove();

		// Registered here rather than in app.html so it happens once the application is running,
		// and so the registration is available to the parts of the interface that need it.
		void serviceWorker();
		void prepareMediaFiles().catch((error) => console.error('Moving media files', error));
		startCopying();
		startSending();
		// Transcribes waiting videos on any page while Reader is open (spec 008, FR-015).
		const stopTranscriber = startTranscriber();

		// Encounters a killed app left waiting (a ride with the screen locked): written now, and
		// every few minutes, since a stash only counts as abandoned once it stops being updated.
		void session().then(({ repository }) => {
			void recoverUnsent(repository);
			setInterval(() => void recoverUnsent(repository), 5 * 60_000);
		});

		// Catch up the documents the reader has not opened (FR-016). Started once, from the layout,
		// because it is about the library rather than about any screen — and starting it per screen
		// would mean several sweeps competing for the same storage.
		//
		// Deliberately late and deliberately quiet. It waits until the storage has answered the screen
		// being opened (the first idle moment came before the library had even asked: issue #1), so it
		// never competes with the work of actually opening the application, and it stops the moment the
		// page stops being visible, because that is when this copy gives up the storage lease
		// (FR-018, FR-019).
		void startCatchUp();
		return stopTranscriber;
	});

	async function startCatchUp() {
		await whenIdle();
		if (!browser) return;

		try {
			const { repository } = await session();
			await repository.whenQuiet(1000);
			if (document.visibilityState !== 'visible') return;
			// Corrections first: they move tokens, which the memory sweep then reads.
			// In steps, so the screen's own calls never wait long behind it.
			for (let next: number | null = 0; next !== null;) {
				if (document.visibilityState !== 'visible') return;
				next = (await repository.reapplyCorrections(next, 150))?.next ?? null;
			}
			// Memory first: a batch takes milliseconds, where a document's re-segmentation takes seconds.
			await sweepStaleMemory(repository, () => document.visibilityState === 'visible');
			await sweepStaleDocuments(
				repository,
				await activeAnalyzer(),
				() => document.visibilityState === 'visible',
				{
					onFailure: (documentId, error) =>
						void repository.recordDiagnostic(
							'analysis',
							`Could not re-segment document ${documentId}: ${describeError(error)}`
						),
					// A document being read right now should improve while it is being read, rather
					// than at the next time it happens to be opened (ADR-0016) — which means both
					// telling the page about it and doing that document first.
					onAdvance: noteUpgraded,
					prefer: () => {
						const open = Number(page.params.id);
						return Number.isFinite(open) ? open : undefined;
					}
				}
			);
		} catch {
			// Nothing here is worth telling the reader about. The sweep is the application catching
			// up with itself.
			//
			// It used to be able to add that every document re-derives the moment it is opened
			// anyway, so a failed sweep cost nothing. That is no longer true: opening a document
			// re-derives it only when its tokens are too poor to show, because the model costs
			// about 4 s per 1,000 characters and paying that on open failed SC-004 (research.md
			// R18). **The sweep is now the only thing that upgrades a readable document.** If it
			// never runs, the reader keeps dictionary segmentation — which is legible, and was the
			// shipped analyzer until this slice, so the floor is a previous release rather than
			// nothing.
		}
	}

	/** The first moment nothing more urgent is happening. */
	function whenIdle(): Promise<void> {
		return new Promise((resolve) => {
			const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => void })
				.requestIdleCallback;
			if (idle) idle(() => resolve());
			else setTimeout(resolve, 2000);
		});
	}
</script>

<svelte:head>
	<title>Reader</title>
</svelte:head>

<!--
	One region, above the page, where the application says things about itself rather than about
	what the reader is reading: that it can be installed, that a new version is ready, that it
	cannot save right now.

	It exists as a single slot because three separate pieces of work each want to put a notice
	here, and three separate edits to this file would be three chances to disagree about where
	notices go. The order is fixed and deliberate — the read-only notice is last so that it sits
	closest to the content it is about, and it is the one that matters most.

	Nothing renders when there is nothing to say, and the region itself carries no styling of its
	own — so with no notices it occupies no space. A permanently occupied strip at the top of a
	reading application would be worse than any of the notices are good.
-->
<div class="notices">
	{#if VERIFICATION}
		<p role="status">Test reader — separate learning history and backup service.</p>
	{/if}
	<InstallOffer />
	<UpdateOffer />
	<ReadOnlyNotice />
	<SafeguardNotice />
</div>

<main class:tabbed>
	{@render children()}
</main>
{#if tabbed}<TabBar />{/if}
