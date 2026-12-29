// Exercise the actual public example generator, not its editing function or a simplified panel.
export async function createRewardPanelProject(parent: string): Promise<string> {
	const example = await import(new URL('../../../examples/reward-panel-states/index.mjs', import.meta.url).href);
	return example.createRewardPanelProject(parent);
}

const intro = {
	target: 'self',
	duration: '0.4s',
	ease: 'QuadOut',
	alpha: [0, 1] as [number, number],
	offsetY: [24, 0] as [number, number],
};
export const rewardPanelRequest = {
	component: 'Main/RewardPanel',
	mode: 'draft' as const,
	states: {
		rewardState: {
			Locked: {
				'claimButton.title': '未达成',
				'claimButton.touchable': false,
				'claimButton.grayed': true,
				'claimedMark.visible': false,
			},
			Claimable: {
				'claimButton.title': '领取奖励',
				'claimButton.touchable': true,
				'claimButton.grayed': false,
				'claimedMark.visible': false,
			},
			Claimed: {
				'claimButton.title': '已领取',
				'claimButton.touchable': false,
				'claimButton.grayed': true,
				'claimedMark.visible': true,
			},
		},
	},
	transitions: { intro },
};
