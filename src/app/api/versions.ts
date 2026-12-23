import { apiClient } from "./client";

// ─── 画布版本历史(Versions)────────────────────────────────────────────
// 手动/关键操作打点的画布快照,协作误操作后可一键回滚。

export type CanvasVersion = {
  id: string;
  label: string;
  author_name: string;
  created_at: string;
};

/** 某项目的版本列表(时间倒序)。 */
export function listVersions(projectId: string): Promise<CanvasVersion[]> {
  return apiClient.get<CanvasVersion[]>(`/api/app/projects/${projectId}/versions`);
}

type VersionReceipt = { id: string; version: number };

export function saveVersion(projectId: string, label: string, expectedVersion: number): Promise<VersionReceipt> {
  return apiClient.post<VersionReceipt>(`/api/app/projects/${projectId}/versions`, {
    label, expected_version: expectedVersion,
  });
}

/** The returned id identifies the automatic backup in the same transaction. */
export function restoreVersion(projectId: string, versionId: string, expectedVersion: number): Promise<VersionReceipt> {
  return apiClient.post<VersionReceipt>(`/api/app/versions/${versionId}/restore`, {
    project_id: projectId, expected_version: expectedVersion,
  });
}
