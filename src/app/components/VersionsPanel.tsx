import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../api/client';
import { useStore } from '../store';
import { taskAccountSession } from '../task-events';
import { History, Loader2, RotateCcw, Save, X } from 'lucide-react';

import { listVersions, restoreVersion, saveVersion, type CanvasVersion } from '../api/versions';

// ─── 版本历史面板 ─────────────────────────────────────────────────────────
// 右侧抽屉:保存当前画布为版本、查看历史、一键回滚(后端先自动备份,故可撤销)。
// 协作误删/写坏画布的安全网。

type Props = {
  open: boolean;
  projectId: string;
  language: 'zh' | 'en';
  onClose: () => void;
  readOnly: boolean;
};

export function VersionsPanel({ open, projectId, language, onClose, readOnly }: Props) {
  const zh = language === 'zh';
  const [versions, setVersions] = useState<CanvasVersion[]>([]);
  const [loading, setLoading] = useState(false);
  const [label, setLabel] = useState('');
  const [operation, setOperation] = useState<string | null>(null);
  const busy = useRef(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [listFailed, setListFailed] = useState(false);
  const lookup = useRef(0);
  const saving = operation === 'save';

  const refresh = useCallback(async () => {
    const request = ++lookup.current;
    setLoading(true);
    setListFailed(false);
    try {
      const list = await listVersions(projectId);
      if (request === lookup.current) setVersions(list);
    } catch {
      if (request === lookup.current) setListFailed(true);
    } finally {
      if (request === lookup.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (open) void refresh();
    return () => { lookup.current++; };
  }, [open, refresh]);

  const run = async (versionId?: string) => {
    if (readOnly || busy.current) return;
    const epoch = taskAccountSession();
    const active = () => epoch === taskAccountSession() && useStore.getState().activeBackendProjectId === projectId;
    const unavailable = zh ? '请等待画布加载完成，处理保存冲突后重试。' : 'Wait for loading to finish and resolve save conflicts first.';
    const state = useStore.getState();
    if (!active() || !state.canvasHydrated || state.backendSyncing || state.canvasSaveConflict) {
      setNote(unavailable); return;
    }
    busy.current = true;
    setOperation(versionId ?? 'save');
    setNote('');
    setConfirmId(null);
    let restored = false;
    const reloadFailed = zh ? '服务器已恢复，画布重载失败。请重新加载服务器版本。'
      : 'Restored on the server. Reload failed. Please reload the server version.';
    try {
      const saved = await state.saveCanvasToBackend();
      const latest = useStore.getState();
      if (!active()) return;
      if (!saved || latest.hasUnsavedCanvasChanges() || latest.canvasSaveConflict || latest.canvasSaveStatus === 'error') {
        setNote(zh ? '当前编辑未保存，已停止操作。请检查画布保存状态后重试。' : 'Current edits were not saved. Check the save status and retry.');
        return;
      }
      if (!latest.canvasHydrated || latest.backendSyncing) { setNote(unavailable); return; }
      const revision = latest.canvasRevision;
      if (versionId) {
        const receipt = await restoreVersion(projectId, versionId, revision);
        if (!active()) return;
        restored = true;
        const confirmed = Boolean(receipt?.id && Number.isSafeInteger(receipt.version) && receipt.version > revision);
        // Older servers return 204. The GET must prove a newer server revision.
        const loaded = await latest.reloadActiveCanvas(confirmed ? receipt.version : revision + 1);
        if (!active()) return;
        if (!loaded) { setNote(reloadFailed); return; }
        if (!confirmed) setNote(zh ? '已重新加载服务器画布，旧版服务未确认自动备份。' : 'Canvas reloaded. The server did not confirm a backup.');
        else if (useStore.getState().canvasRevision > receipt.version) {
          setNote(zh ? '已恢复并备份。其他人又有更新，已加载最新画布。' : 'Restored and backed up. A newer edit was loaded.');
        } else setNote(zh ? '已恢复，原状态已自动备份。' : 'Restored. The previous state was backed up.');
      } else {
        const receipt = await saveVersion(projectId, label.trim(), revision);
        if (!active()) return;
        if (receipt?.id && receipt.version === revision) {
          setLabel('');
          setNote(zh ? '已保存当前版本' : 'Version saved');
        } else setNote(zh ? '服务器未确认保存的修订号，请核对版本历史。' : 'Revision unconfirmed. Check the version history.');
      }
      await refresh();
    } catch (error) {
      if (!active()) return;
      if (restored) setNote(reloadFailed);
      else if (error instanceof ApiClientError && error.status === 409) {
        setNote(zh ? '画布已更新，操作已取消。请先加载最新版本。' : 'Canvas changed. Reload the latest version first.');
      } else setNote(versionId ? (zh ? '未能备份并恢复版本，请检查后重试。' : 'Backup and restore failed. Please retry.')
        : (zh ? '保存版本失败，请重试。' : 'Version save failed. Please retry.'));
    } finally {
      busy.current = false;
      setOperation(null);
    }
  };

  const fmt = (iso: string) => new Date(iso).toLocaleString(zh ? 'zh-CN' : undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  if (!open) return null;

  return (
    <div
      className="absolute right-0 top-0 z-[70] flex h-full w-[320px] flex-col border-l border-white/10 bg-[#14161b]/98 shadow-[-16px_0_48px_-24px_rgba(0,0,0,0.8)] backdrop-blur-xl"
      data-testid="versions-panel"
    >
      <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-medium text-neutral-200">
          <History className="h-4 w-4 text-cyan-300" />
          {zh ? '版本历史' : 'Version history'}
        </div>
        <button type="button" onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 transition hover:bg-white/[0.06]"><X className="h-4 w-4" /></button>
      </div>

      {/* 保存当前版本 */}
      <div className="border-b border-white/[0.06] p-3">
        {!readOnly && <div className="flex items-center gap-1.5">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void run(); }}
            maxLength={120}
            placeholder={zh ? '版本备注(可选)' : 'Label (optional)'}
            className="h-8 flex-1 rounded-lg border border-white/10 bg-black/20 px-2.5 text-[12px] text-neutral-100 outline-none placeholder:text-neutral-600 focus:border-cyan-400/40"
          />
          <button
            type="button"
            onClick={() => void run()}
            disabled={operation !== null}
            data-testid="save-version"
            className="flex h-8 items-center gap-1 rounded-lg border border-cyan-400/40 bg-cyan-400/12 px-2.5 text-[12px] text-cyan-200 transition hover:bg-cyan-400/20 disabled:opacity-40"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {zh ? '保存版本' : 'Save'}
          </button>
        </div>}
        {note ? <div role="status" className="mt-1.5 text-[11px] text-cyan-300/80">{note}</div> : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {listFailed ? (
          <button type="button" onClick={() => void refresh()}>{zh ? '版本列表加载失败，点击重试。' : 'Retry loading versions'}</button>
        ) : loading ? (
          <div className="flex h-32 items-center justify-center gap-2 text-[13px] text-neutral-500"><Loader2 className="h-4 w-4 animate-spin" />{zh ? '加载中…' : 'Loading…'}</div>
        ) : versions.length === 0 ? (
          <div className="flex h-32 flex-col items-center justify-center gap-1 text-[13px] text-neutral-600">
            <History className="h-6 w-6 opacity-40" />
            {zh ? '还没有保存的版本' : 'No versions yet'}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {versions.map((v) => (
              <div key={v.id} className="rounded-xl border border-white/10 bg-white/[0.02] p-3" data-testid="version-item">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[12.5px] text-neutral-200">{v.label || (zh ? '未命名版本' : 'Untitled')}</span>
                  {readOnly ? null : confirmId === v.id ? (
                    <div className="ml-auto flex items-center gap-1">
                      <button type="button" onClick={() => void run(v.id)} className="rounded-md border border-cyan-400/40 bg-cyan-400/12 px-2 py-0.5 text-[11px] text-cyan-200" data-testid="confirm-restore">{zh ? '确认恢复' : 'Confirm'}</button>
                      <button type="button" onClick={() => setConfirmId(null)} className="rounded-md px-1.5 py-0.5 text-[11px] text-neutral-500 hover:text-neutral-300">{zh ? '取消' : 'Cancel'}</button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmId(v.id)}
                      disabled={operation !== null}
                      data-testid="restore-version"
                      className="ml-auto flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-neutral-400 transition hover:bg-white/[0.06] hover:text-cyan-200 disabled:opacity-40"
                    >
                      {operation === v.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
                      {zh ? '恢复' : 'Restore'}
                    </button>
                  )}
                </div>
                <div className="mt-1 text-[11px] text-neutral-600">
                  {fmt(v.created_at)}{v.author_name ? ` · ${v.author_name}` : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
