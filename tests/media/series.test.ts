import { describe, it, expect } from 'vitest';
import { episodeOf, episodeTitle, groupSeries, nextEpisode } from '../../src/lib/media/series';

// Real YouTube titles of the series on the reader's list (2026-11-13 search).
const titles: [string, string | null, number?][] = [
	[
		'【Multi SUB】老爹坚持去美国惹大儿媳不快，邋遢生活习惯令二儿媳当众发火《都挺好 All is Well》第04集#姚晨 #倪大红 【正午阳光官方频道】',
		'都挺好',
		4
	],
	['都挺好 15（姚晨、倪大红、郭京飞、高露 领衔主演）', '都挺好', 15],
	['FULL🏡【中式教育】小舍得 EP13 ALoveForDilemma | 宋佳×佟大为', '小舍得', 13],
	['大江大河3之岁月如歌 第2集（王凯、杨烁、董子健、杨采钰 领衔主演）', '大江大河3之岁月如歌', 2],
	['小巷人家 05 | Romance in the Alley EP05 小院喜提电视机！', '小巷人家', 5],
	['【热血漫改✨人生如棋】围棋和朋友｜棋魂 Hikaru No Go EP08｜爱奇艺华语剧场', '棋魂', 8],
	['《最好的我们 With You》EP12 刘昊然x谭松韵上演青春校园双向暗恋！', '最好的我们', 12],
	['Peppa Pig 小猪佩奇 | 泥坑', null],
	['非诚勿扰 20230812', null]
];

describe('series from titles', () => {
	it.each(titles)('%s', (title, series, number) => {
		const found = episodeOf(title);
		expect(found && { series: found.series, number: found.number }).toEqual(
			series === null ? null : { series, number }
		);
	});

	it('folds two or more episodes into one item at the newest, in episode order', () => {
		const doc = (id: number, title: string) => ({ id, title, createdAt: '', characterCount: 1 });
		const items = groupSeries([
			doc(5, '《都挺好》第02集'),
			doc(4, 'Boonie Bears'),
			doc(3, '《都挺好》第01集'),
			doc(2, '小舍得 EP01'),
			doc(1, '《都挺好》第03集')
		]);
		expect(
			items.map((i) => (i.kind === 'series' ? i.episodes.map((e) => e.id) : i.document.id))
		).toEqual([[3, 5, 1], 4, 2]);
		const episodes = items[0].kind === 'series' ? items[0].episodes : [];
		expect(nextEpisode(episodes, new Map())!.id).toBe(3);
		expect(nextEpisode(episodes, new Map([[5, 0.4]]))!.id).toBe(5);
		expect(
			nextEpisode(
				episodes,
				new Map([
					[3, 1],
					[5, 0.95]
				])
			)!.id
		).toBe(1);
		expect(nextEpisode(episodes, new Map([[1, 0.95]]))).toBeUndefined();
	});
});

it('shortens an episode title to its own words', () => {
	expect(
		episodeTitle(
			'【Multi SUB】老爹坚持去美国惹大儿媳不快，邋遢生活习惯令二儿媳当众发火《都挺好 All is Well》第04集#姚晨'
		)
	).toBe('老爹坚持去美国惹大儿媳不快，邋遢生活习惯令二儿媳当众发火');
	expect(episodeTitle('都挺好 15（姚晨、倪大红）')).toBe('都挺好 15（姚晨、倪大红）');
});
