import { tr } from '../lib/i18n.ts';
import { useId, useState } from 'react';
import { FolderOpen, X } from 'lucide-react';
import type { Goal, GoalRemoteConfig, SshDirectoryListing } from '../../../shared/types.ts';
import { fetchSshDirectories, getErrorMessage } from '../lib/api.ts';

type DirectoryProps = GoalRemoteConfig & { onChange: (path: string) => void };

export function SshDirectoryField({ goals, sshTarget, remoteCwd, onChange }: DirectoryProps & { goals: Goal[] }) {
  const listId = useId();
  const paths = new Set(goals.flatMap(({ remote }) =>
    remote && remote.sshTarget === sshTarget ? [remote.remoteCwd] : []));
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 4, fontSize: 'var(--text-caption)' }}>
      <input className="tf-input tf-mono" style={{ fontSize: 'inherit' }} required
        aria-label={tr('远端目录')} placeholder={tr('远端目录 (~/repo)')} title={remoteCwd}
        list={paths.size ? listId : undefined} autoComplete="off"
        value={remoteCwd} onChange={event => onChange(event.target.value)} />
      <datalist id={listId}>
        {[...paths].map(path => <option key={path} value={path} />)}
      </datalist>
      <DirectoryBrowser key={JSON.stringify([sshTarget, remoteCwd])}
        sshTarget={sshTarget} remoteCwd={remoteCwd.trim()} onChange={onChange} />
    </div>
  );
}

function DirectoryBrowser({ sshTarget, remoteCwd, onChange }: DirectoryProps) {
  const [view, setView] = useState<SshDirectoryListing | 'loading' | { error: string } | null>(null);

  async function browse(path: string) {
    setView('loading');
    try {
      setView(await fetchSshDirectories({ sshTarget, remoteCwd: path }));
    } catch (err) {
      setView({ error: getErrorMessage(err) });
    }
  }

  return (
    <>
      <button type="button" className="tf-icon-btn" aria-label={tr('浏览远端目录')} aria-expanded={!!view}
        title={view ? tr('关闭目录浏览') : tr('浏览远端目录（留空从主目录开始）')}
        disabled={!sshTarget || view === 'loading'}
        onClick={() => view ? setView(null) : void browse(remoteCwd || '~')}>
        {view ? <X size={14} /> : <FolderOpen size={14} />}
      </button>
      {view && (
        <div style={{ gridColumn: '1 / -1', overflowWrap: 'anywhere' }}>
          {view === 'loading' ? <span role="status">{tr('读取目录中…')}</span> : 'error' in view ? (
            <>
              <div role="alert" style={{ color: 'var(--color-danger)' }}>{view.error}</div>
              <button type="button" className="tf-btn tf-btn-sm" onClick={() => void browse('~')}>{tr('从主目录开始')}</button>
            </>
          ) : (
            <>
              <div className="tf-mono">{view.path}</div>
              <div style={{ display: 'flex', gap: 4, marginBlock: 4 }}>
                <button type="button" className="tf-btn tf-btn-sm" disabled={view.path === '/'}
                  onClick={() => void browse(view.path.slice(0, view.path.lastIndexOf('/')) || '/')}>{tr('上一级')}</button>
                <button type="button" className="tf-btn tf-btn-sm" onClick={() => {
                  onChange(view.path);
                  setView(null);
                }}>{tr('选择此目录')}</button>
              </div>
              <div style={{ maxHeight: 144, overflowY: 'auto' }}>
                {view.directories.map(name => (
                  <button type="button" key={name} className="tf-btn tf-btn-sm tf-btn-ghost"
                    style={{ width: '100%', justifyContent: 'flex-start' }} title={name}
                    onClick={() => void browse((view.path === '/' ? '' : view.path) + '/' + name)}>
                    <span className="tf-mono tf-clamp-1">{name}/</span>
                  </button>
                ))}
                {!view.directories.length && tr('没有可显示的子目录')}
                {view.truncated && tr('仅显示部分子目录，其他路径请手动输入。')}
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
