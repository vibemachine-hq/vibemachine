/**
 * Notices (task VM-882, SPEC §4.5): the one option of a notice item, and the `dedup_key` prefix of a notice shown to a
 * lane's dev runs (`notice-lane:<lane id>`) until the lane's next merge.
 */
export const NOTICE_OK = 'ok';
export const NOTICE_LANE_PREFIX = 'notice-lane:';
