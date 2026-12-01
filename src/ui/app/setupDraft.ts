import type { Repo } from "../../engine/db/repo";
import type { Platform } from "../../platform";

export const DRAFT_SLOT_SETTING = "setupDraftSlot";

/** Removes a draft key slot after any write still in flight. */
export async function dropDraft(platform: Platform, pending: Promise<unknown>, slot: string): Promise<void> {
  await pending;
  await platform.secrets.remove(slot).catch(() => {});
}

/** At start: a draft key left by a setup page that never closed (the app was killed) is removed. */
export async function sweepDraftKey(platform: Platform, repo: Repo): Promise<void> {
  const slot = await repo.getSetting<string | null>(DRAFT_SLOT_SETTING, null);
  if (!slot) return;
  await platform.secrets.remove(slot).catch(() => {});
  await repo.setSetting(DRAFT_SLOT_SETTING, null);
}
