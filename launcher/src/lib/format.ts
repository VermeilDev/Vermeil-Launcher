// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

/** Compact download/follower counts: 1.2M, 4.5k, 812. */
export function formatDownloads(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "k";
  return n.toString();
}

/** File sizes in decimal units. Callers that want "" for an unknown size check first. */
export function formatSize(bytes: number): string {
  if (bytes >= 1_000_000) return (bytes / 1_000_000).toFixed(1) + " MB";
  if (bytes >= 1_000) return (bytes / 1_000).toFixed(1) + " KB";
  return bytes + " B";
}

/** Format allocated RAM in GB, e.g. 4096 -> "4 GB", 6144 -> "6 GB", 4000 -> "3.9 GB". */
export function formatMemoryGb(mb: number | null | undefined): string {
  const val = mb ?? 4096;
  const gb = val / 1024;
  if (Number.isInteger(gb)) {
    return `${gb} GB`;
  }
  return `${Math.round(gb * 10) / 10} GB`;
}

/**
 * A project's supported MC versions as a single range, e.g. `1.8.9–1.21.4`.
 *
 * The list arrives unsorted or string-sorted (CurseForge), so it's sorted
 * numerically — lexical order would put "1.10" before "1.9.4" and render the
 * range backwards. Prereleases and snapshots are dropped when any plain release
 * exists, since they'd widen the range without telling the reader anything.
 */
export function formatVersionRange(versions: string[] | undefined): string {
  if (!versions || versions.length === 0) return "";
  const releases = versions.filter((v) => /^\d+(\.\d+)*$/.test(v));
  const list = (releases.length > 0 ? releases : versions).slice();
  const cmp = (a: string, b: string): number => {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] ?? 0) - (pb[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  if (releases.length > 0) list.sort(cmp);
  if (list.length === 1) return list[0];
  return `${list[0]}–${list[list.length - 1]}`;
}

/** Format an ISO date string as e.g. "Oct 1, 2026". */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** Format playtime seconds into compact hours/minutes (e.g. "14h 25m", "< 1m", "0m"). */
export function formatPlaytime(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "0m";
  if (seconds < 60) return "< 1m";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
