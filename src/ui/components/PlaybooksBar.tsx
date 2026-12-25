import { BookmarkPlus, Trash2 } from 'lucide-react';
import { BUILTIN_PLAYBOOKS } from '../../engine/playbooks';
import { useAppStore } from '../../store/useAppStore';

export function PlaybooksBar() {
  const customPlaybooks = useAppStore((s) => s.customPlaybooks);
  const activeId = useAppStore((s) => s.activePlaybookId);
  const applyPlaybookById = useAppStore((s) => s.applyPlaybookById);
  const saveCustomPlaybook = useAppStore((s) => s.saveCustomPlaybook);
  const deleteCustomPlaybook = useAppStore((s) => s.deleteCustomPlaybook);
  const runGeneration = useAppStore((s) => s.runGeneration);
  const setToast = useAppStore((s) => s.setToast);

  const all = [...BUILTIN_PLAYBOOKS, ...customPlaybooks];

  const handleSave = () => {
    const name = window.prompt('Playbook name (e.g. "My Friday Condor"):');
    if (!name || !name.trim()) return;
    const desc = window.prompt('Short note (optional):') ?? '';
    saveCustomPlaybook(name, desc);
    setToast(`Saved playbook "${name.trim()}".`);
  };

  return (
    <div className="card" style={{ padding: '7px 9px' }}>
      <div className="card-title" style={{ marginBottom: 5 }}>
        <span>Playbooks</span>
        <button className="btn btn-xs" onClick={handleSave} title="Save current filter & weights as playbook">
          <BookmarkPlus size={11} /> Save Current
        </button>
      </div>
      <div className="chip-grid">
        {all.map((pb) => {
          const isActive = pb.id === activeId;
          return (
            <span key={pb.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <button
                className={`chip ${isActive ? 'active' : ''}`}
                title={pb.description}
                onClick={() => {
                  applyPlaybookById(pb.id);
                  setToast(`Applied "${pb.name}".`);
                  runGeneration();
                }}
              >
                {pb.name}
              </button>
              {!pb.isBuiltin && (
                <button
                  className="btn btn-icon btn-danger"
                  style={{ width: 20, height: 20 }}
                  onClick={() => deleteCustomPlaybook(pb.id)}
                  aria-label={`Delete playbook ${pb.name}`}
                  title="Delete playbook"
                >
                  <Trash2 size={9} aria-hidden="true" />
                </button>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}
