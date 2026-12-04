import type { DocumentId } from '$lib/domain/types';
import type { DocumentSummary } from '$lib/storage/repository';

/**
 * Episodes of one series, grouped from their titles alone (no stored playlist): YouTube titles are
 * all the app knows, and a title this cannot read stays a video of its own, as before.
 */
export interface Episode {
	series: string;
	number: number;
}

const HAN = /[\p{Script=Han}][\p{Script=Han}\d之·]*/gu;
const MARKER = /第\s*(\d+)\s*集|EP\s*(\d+)(?!\d)/i;

/** The first Chinese name in `text`, or the last one when `last`. */
function nameIn(text: string, last = false): string | undefined {
	const names = text.match(HAN);
	return names ? (last ? names.at(-1) : names[0]) : undefined;
}

/**
 * `《都挺好 All is Well》第04集`, `小舍得 EP13 …`, `大江大河3之岁月如歌 第2集`, `都挺好 15（…）`: the
 * series is the name in 《》 before the number, or else the Chinese name just before it.
 */
export function episodeOf(title: string): Episode | null {
	const quoted = /《([^》]+)》\s*(?:第\s*(\d+)\s*集|EP\s*(\d+))/i.exec(title);
	if (quoted) {
		const series = nameIn(quoted[1]);
		if (series) return { series, number: Number(quoted[2] ?? quoted[3]) };
	}
	for (const part of title.split(/[|｜【】]/)) {
		const marker = MARKER.exec(part);
		if (marker) {
			const series = nameIn(part.slice(0, marker.index), true);
			if (series) return { series, number: Number(marker[1] ?? marker[2]) };
			continue;
		}
		const bare = /^\s*([\p{Script=Han}][\p{Script=Han}\d之·]*)\s+(\d{1,3})(?=\s|（|\(|$)/u.exec(
			part
		);
		if (bare) return { series: bare[1], number: Number(bare[2]) };
	}
	return null;
}

/** An episode's own words: the title without 【tags】 and from the series name and number on. */
export function episodeTitle(title: string): string {
	const bare = title.replace(/【[^】]*】/g, '');
	const end = bare.search(/《|第\s*\d+\s*集|EP\s*\d+/i);
	const own = (end > 0 ? bare.slice(0, end) : bare).replace(/[\s|｜#]+$/, '').trim();
	return own || title;
}

export type LibraryItem =
	| { kind: 'document'; document: DocumentSummary }
	| { kind: 'series'; name: string; episodes: DocumentSummary[] };

/**
 * The library with each series of two or more episodes folded into one item, in episode order, at
 * the place of the first of them in `documents` (the newest, as the library is listed).
 */
export function groupSeries(documents: readonly DocumentSummary[]): LibraryItem[] {
	const found = new Map<string, { document: DocumentSummary; number: number }[]>();
	for (const document of documents) {
		const episode = episodeOf(document.title);
		if (!episode) continue;
		const list = found.get(episode.series) ?? [];
		list.push({ document, number: episode.number });
		found.set(episode.series, list);
	}
	const items: LibraryItem[] = [];
	const placed = new Set<string>();
	for (const document of documents) {
		const series = episodeOf(document.title)?.series;
		const members = series === undefined ? undefined : found.get(series);
		if (series === undefined || !members || members.length < 2) {
			items.push({ kind: 'document', document });
			continue;
		}
		if (placed.has(series)) continue;
		placed.add(series);
		const episodes = [...members]
			.sort((a, b) => a.number - b.number || a.document.id - b.document.id)
			.map((member) => member.document);
		items.push({ kind: 'series', name: series, episodes });
	}
	return items;
}

/** Played this far, an episode counts as seen: the credits are rarely watched. */
export const SEEN = 0.9;

/**
 * The episode to watch now: the last one started if it is not yet seen, else the one after it, else
 * the first; undefined once the last is seen.
 */
export function nextEpisode(
	episodes: readonly DocumentSummary[],
	watched: ReadonlyMap<DocumentId, number>
): DocumentSummary | undefined {
	const started = episodes.findLastIndex((episode) => (watched.get(episode.id) ?? 0) > 0);
	if (started < 0) return episodes[0];
	return (watched.get(episodes[started].id) ?? 0) < SEEN
		? episodes[started]
		: episodes[started + 1];
}

/** The episode after `id` in its series among `documents`, if any. */
export function episodeAfter(
	documents: readonly DocumentSummary[],
	id: DocumentId
): DocumentSummary | undefined {
	for (const item of groupSeries(documents)) {
		if (item.kind !== 'series') continue;
		const at = item.episodes.findIndex((episode) => episode.id === id);
		if (at >= 0) return item.episodes[at + 1];
	}
	return undefined;
}
