// Local, immutable sprite coordinates. Each sheet contains three characters
// across columns and neutral / working / raised poses down its three rows.
const POSE_ROWS = Object.freeze({ neutral: 0, working: 1, raised: 2 });
const CHARACTERS = Object.freeze([
    ['银发工装', 'male'], ['紫发连帽', 'female'], ['棕发眼镜', 'male'],
    ['蓝发机能', 'male'], ['银发长发', 'female'], ['暖棕卷发', 'female'],
    ['粉发短款', 'female'], ['黑发机能', 'male'], ['浅金眼镜', 'male'],
    ['墨绿双辫', 'female'], ['赤发马甲', 'male'], ['紫发短款', 'female'],
].map(([label, gender]) => Object.freeze({ label, gender })));

const PRESETS = Object.freeze(CHARACTERS.map((character, index) => Object.freeze({
    id: `chibi-${String(index + 1).padStart(2, '0')}`,
    label: character.label,
    gender: character.gender,
    sheet: `/static/avatar-chibi-v1-${String(Math.floor(index / 3) + 1).padStart(2, '0')}.webp`,
    column: index % 3,
    columns: 3,
    rows: 3,
    poses: POSE_ROWS,
})));

/** Read-only options for the portrait picker; there are no remote asset URLs. */
export function colleaguePresets() { return PRESETS; }
