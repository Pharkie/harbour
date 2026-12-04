import type { JointReview } from "../lib/joint-reviews.js";

// No joint reviews: a retired item is something a journal imported from OJS
// carries, and an installation that has none lists none.
export const JOINT_REVIEWS: readonly JointReview[] = [];
