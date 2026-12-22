// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import type { Rule } from "../types.ts";
import { testDeleted } from "./POD001-test-deleted.ts";
import { testSkipped } from "./POD002-test-skipped.ts";
import { assertionRemoved } from "./POD003-assertion-removed.ts";
import { assertionWeakened } from "./POD004-assertion-weakened.ts";
import { vacuousAssertion } from "./POD005-vacuous-assertion.ts";
import { guardrailModified } from "./POD008-guardrail-modified.ts";
import { claimMismatch } from "./POD013-claim-mismatch.ts";

export const rules: readonly Rule[] = [testDeleted, testSkipped, assertionRemoved, assertionWeakened, vacuousAssertion, guardrailModified, claimMismatch];
