import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  Eye,
  ImagePlus,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  X,
} from 'lucide-react';
import { liveState } from '../../shared/live-progress';
import { directPrompt, runLabels, type CanonicalSession, type CanonicalSessionSummary, type ChatAgent, type DesktopAgent } from '../../shared/ir';
import type { AppLinkStatus, AttachedImage, ChatUpdate, DirectModel, DirectStatus } from '../../shared/types';
import { AgentBrandIcon, ModelBrandIcon } from './BrandIcons';

export const chatNames: Record<DesktopAgent, string> = { codex: 'Codex', antigravity: 'Antigravity', workbuddy: 'WorkBuddy' };
const agents: DesktopAgent[] = ['codex', 'antigravity', 'workbuddy'];
const aliases = [
  { id: 'pro', label: 'pro', desc: '旗舰默认' },
  { id: 'flash', label: 'flash', desc: '快速响应' },
  { id: 'flash_lite', label: 'flash_lite', desc: '极速轻量' },
];

const modeLabels = {
  app: 'App 直连',
  cli: '窗口内直聊（CLI）',
  desktop: '手动复制到 App',
} as const;

const effortOrder: Record<string, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };
const effortZh: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };

interface ModelVariant {
  id: string;
  rawVariant: string;
  label: string;
  fullLabel: string;
}

interface ModelFamily {
  name: string;
  submenuTitle: string;
  variants: ModelVariant[];
}

function groupModels(models: DirectModel[]): ModelFamily[] {
  const map = new Map<string, ModelVariant[]>();
  const order: string[] = [];
  for (const m of models) {
    if (aliases.some(a => a.id === m.id)) continue;
    const match = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(m.label.trim());
    const family = match ? match[1].trim() : m.label.trim();
    const rawVariant = match ? match[2].trim() : '';
    const key = rawVariant.toLowerCase();
    const variantLabel = effortZh[key] ?? rawVariant;
    let list = map.get(family);
    if (!list) {
      list = [];
      map.set(family, list);
      order.push(family);
    }
    list.push({ id: m.id, rawVariant, label: variantLabel, fullLabel: m.label });
  }
  return order.map(name => {
    const variants = map.get(name)!;
    const isEffort = variants.every(v => v.rawVariant.toLowerCase() in effortOrder);
    if (isEffort) {
      variants.sort((a, b) => (effortOrder[a.rawVariant.toLowerCase()] ?? 9) - (effortOrder[b.rawVariant.toLowerCase()] ?? 9));
    }
    return {
      name,
      submenuTitle: isEffort ? '思考力度' : '版本',
      variants,
    };
  });
}

interface ResolvedModel {
  family: string;
  tier: string;
  full: string;
}

function titleWord(w: string): string {
  return w ? w[0].toUpperCase() + w.slice(1) : w;
}

function formatModelFallback(rawId: string): ResolvedModel {
  const id = rawId.trim();
  const low = id.toLowerCase();
  if (low === 'gemini-pro-orchestrator-neon') return { family: 'Orchestrator', tier: 'Neon', full: 'Orchestrator (Neon)' };
  if (low === 'gemini-pro-orchestrator') return { family: 'Orchestrator', tier: 'Carbon', full: 'Orchestrator (Carbon)' };
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-(low|medium|high|xhigh))?$/i.exec(id);
  if (claude) {
    const family = `Claude ${titleWord(claude[1].toLowerCase())} ${claude[2]}.${claude[3]}`;
    const tier = claude[4] ? effortZh[claude[4].toLowerCase()] ?? claude[4] : '';
    return { family, tier, full: tier ? `${family} (${titleWord(claude[4]!.toLowerCase())})` : family };
  }
  const gemini = /^gemini-(?:\d+-)?(neon|carbon|helium|hydrogen)(?:-tiered)?(?:-(low|medium|high|xhigh))?$/i.exec(id);
  if (gemini) {
    const family = `Gemini ${titleWord(gemini[1].toLowerCase())}`;
    const tier = gemini[2] ? effortZh[gemini[2].toLowerCase()] ?? gemini[2] : '';
    return { family, tier, full: tier ? `${family} (${titleWord(gemini[2]!.toLowerCase())})` : family };
  }
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/i.exec(id);
  if (gpt) {
    const suffix = gpt[2] ? ' ' + gpt[2].split('-').map(titleWord).join(' ') : '';
    const family = `GPT-${gpt[1]}${suffix}`;
    return { family, tier: '', full: family };
  }
  if (low === 'fast-model') return { family: '快速', tier: '', full: '快速 (fast-model)' };
  if (low === 'balanced-model') return { family: '均衡', tier: '', full: '均衡 (balanced-model)' };
  if (low === 'deep-model') return { family: '极致', tier: '', full: '极致 (deep-model)' };
  if (low === 'hy4std') return { family: 'Hy4', tier: '', full: 'Hy4' };
  if (low === 'hy4.1-flash' || low === 'hy4.1-flash-paid') return { family: 'Hy4.1 Flash', tier: '', full: 'Hy4.1 Flash' };
  const deepseek = /^deepseek-(.+)$/i.exec(id);
  if (deepseek) {
    const rest = deepseek[1].split('-').map(p => /^v\d/i.test(p) ? p.toUpperCase() : titleWord(p)).join('-');
    const family = `DeepSeek-${rest}`;
    return { family, tier: '', full: family };
  }
  const minimax = /^minimax-(.+)$/i.exec(id);
  if (minimax) {
    const rest = minimax[1].split('-').map(p => /^m\d/i.test(p) ? p.toUpperCase() : titleWord(p)).join('-');
    const family = `MiniMax-${rest}`;
    return { family, tier: '', full: family };
  }
  const glm = /^glm-(.+)$/i.exec(id);
  if (glm) {
    const rest = glm[1].split('-').map(titleWord).join('-');
    const family = `GLM-${rest}`;
    return { family, tier: '', full: family };
  }
  const kimi = /^kimi-(.+)$/i.exec(id);
  if (kimi) {
    const rest = kimi[1].split('-').map(p => /^k\d/i.test(p) ? p.toUpperCase() : titleWord(p)).join('-');
    const family = `Kimi-${rest}`;
    return { family, tier: '', full: family };
  }
  const qwen = /^qwen([\d.]+)?(?:-(.+))?$/i.exec(id);
  if (qwen) {
    const ver = qwen[1] ?? '';
    const rest = qwen[2] ? '-' + qwen[2].split('-').map(titleWord).join('-') : '';
    const family = `Qwen${ver}${rest}`;
    return { family, tier: '', full: family };
  }
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(id);
  if (paren) {
    const tier = effortZh[paren[2].trim().toLowerCase()] ?? paren[2].trim();
    return { family: paren[1].trim(), tier, full: id };
  }
  return { family: id, tier: '', full: id };
}

function resolveModelInfo(id: string | undefined, families: ModelFamily[]): ResolvedModel | null {
  if (!id) return null;
  for (const fam of families) {
    const hit = fam.variants.find(v => v.id === id);
    if (hit) return { family: fam.name, tier: hit.label, full: hit.fullLabel };
  }
  const alias = aliases.find(a => a.id === id);
  if (alias) return { family: alias.label, tier: alias.desc, full: alias.label };
  return formatModelFallback(id);
}

function ModelPicker({ value, activeModel, disabled, onChange }: {
  value: string; activeModel?: string; disabled: boolean; onChange: (value: string) => void;
}) {
  const [models, setModels] = useState<DirectModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [activeFamily, setActiveFamily] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  async function load(refresh = false) {
    setLoading(true);
    const list = await window.sessionHub.directModels(refresh).catch(() => []);
    if (list.length) setModels(list);
    setFailed(!list.length);
    setLoading(false);
  }
  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setActiveFamily(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setActiveFamily(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const families = useMemo(() => groupModels(models), [models]);

  const selectedInfo = useMemo(() => resolveModelInfo(value, families), [value, families]);
  const activeInfo = useMemo(() => resolveModelInfo(activeModel, families), [activeModel, families]);
  const shownInfo = selectedInfo ?? activeInfo;

  const activeFamilyObj = activeFamily ? families.find(f => f.name === activeFamily) : undefined;

  const pick = (id: string) => {
    onChange(id);
    setOpen(false);
    setActiveFamily(null);
  };

  return (
    <div className="model-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`model-trigger-btn ${open ? 'open' : ''}`}
        aria-label="Antigravity 模型"
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={disabled}
        title={value
          ? `${selectedInfo?.full ?? value}（${value}）`
          : activeInfo
            ? `跟随 Antigravity 当前模型 · 正在使用：${activeInfo.full}（${activeModel}）`
            : '跟随 Antigravity 当前模型'}
        onClick={() => {
          setOpen(v => {
            const next = !v;
            const targetFamily = selectedInfo?.family ?? activeInfo?.family;
            if (next && targetFamily && families.some(f => f.name === targetFamily)) {
              setActiveFamily(targetFamily);
            } else if (!next) {
              setActiveFamily(null);
            }
            return next;
          });
        }}
      >
        {shownInfo && <ModelBrandIcon label={shownInfo.family} size={13} />}
        <span className="model-trigger-name">{shownInfo ? shownInfo.family : '跟随 App'}</span>
        {shownInfo?.tier && <span className="model-trigger-tier">{shownInfo.tier}</span>}
        {!value && activeInfo && <span className="model-follow-tag">跟随 App</span>}
        <ChevronDown size={13} className="model-trigger-caret" />
      </button>

      {open && (
        <div className="model-menu" role="menu" aria-label="选择 Antigravity 模型">
          <div className="model-menu-head">
            <span>模型</span>
            <button
              type="button"
              className="icon-chip-btn"
              aria-label="刷新模型列表"
              disabled={loading}
              title={failed ? '未获取新列表，请检查本机 agy 登录' : '用 agy models 刷新候选列表'}
              onClick={() => void load(true)}
            >
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
            </button>
          </div>

          <button
            type="button"
            role="menuitemradio"
            aria-checked={!value}
            className={`model-menu-row ${!value ? 'selected' : ''}`}
            onMouseEnter={() => setActiveFamily(null)}
            onClick={() => pick('')}
          >
            <span className="model-row-label">跟随 App</span>
            {activeInfo && (
              <span className="model-row-active-hint" title={activeInfo.full}>
                {activeInfo.family}{activeInfo.tier ? ` ${activeInfo.tier}` : ''}
              </span>
            )}
            <span className="model-row-right">
              {!value && <Check size={14} className="model-check" />}
            </span>
          </button>

          {families.length > 0 && <div className="popover-divider" />}

          {families.map(fam => {
            const chosen = fam.variants.find(v => v.id === value);
            const single = fam.variants.length === 1 && !fam.variants[0].rawVariant;
            const isHovered = activeFamily === fam.name;
            return (
              <button
                key={fam.name}
                type="button"
                role="menuitem"
                className={`model-menu-row ${chosen ? 'selected' : ''} ${isHovered ? 'hovered' : ''}`}
                onMouseEnter={() => setActiveFamily(single ? null : fam.name)}
                onClick={() => {
                  if (single) pick(fam.variants[0].id);
                  else setActiveFamily(fam.name);
                }}
              >
                <ModelBrandIcon label={fam.name} size={14} />
                <span className="model-row-label">{fam.name}</span>
                {chosen?.label && <span className="model-row-tier">{chosen.label}</span>}
                <span className="model-row-right">
                  {single ? (chosen ? <Check size={14} className="model-check" /> : null) : <ChevronRight size={13} className="model-row-arrow" />}
                </span>
              </button>
            );
          })}

          {loading && !families.length && <div className="model-menu-empty">正在查询候选模型…</div>}
          {failed && !families.length && <div className="model-menu-empty">未获取列表，请检查 agy 登录</div>}

          <div className="popover-divider" />
          <button
            type="button"
            role="menuitem"
            className={`model-menu-row ${aliases.some(a => a.id === value) ? 'selected' : ''} ${activeFamily === '__aliases__' ? 'hovered' : ''}`}
            onMouseEnter={() => setActiveFamily('__aliases__')}
            onClick={() => setActiveFamily('__aliases__')}
          >
            <span className="model-row-label muted">模型别名</span>
            {aliases.find(a => a.id === value) && <span className="model-row-tier">{value}</span>}
            <span className="model-row-right"><ChevronRight size={13} className="model-row-arrow" /></span>
          </button>

          {/* Secondary floating submenu on the LEFT side (never clips window right edge) */}
          {activeFamilyObj && (
            <div className="model-submenu" role="menu" aria-label={activeFamilyObj.submenuTitle}>
              <div className="model-menu-head">
                <span>{activeFamilyObj.submenuTitle}</span>
              </div>
              {activeFamilyObj.variants.map(v => (
                <button
                  key={v.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={value === v.id}
                  className={`model-menu-row ${value === v.id ? 'selected' : ''}`}
                  title={v.id}
                  onClick={() => pick(v.id)}
                >
                  <span className="model-row-label">{v.label || v.fullLabel}</span>
                  <span className="model-row-right">
                    {value === v.id && <Check size={14} className="model-check" />}
                  </span>
                </button>
              ))}
            </div>
          )}

          {activeFamily === '__aliases__' && (
            <div className="model-submenu" role="menu" aria-label="模型别名">
              <div className="model-menu-head">
                <span>快速别名</span>
              </div>
              {aliases.map(a => (
                <button
                  key={a.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={value === a.id}
                  className={`model-menu-row ${value === a.id ? 'selected' : ''}`}
                  onClick={() => pick(a.id)}
                >
                  <span className="model-row-label">{a.label}</span>
                  <span className="model-row-tier">{a.desc}</span>
                  <span className="model-row-right">
                    {value === a.id && <Check size={14} className="model-check" />}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface Props {
  session: CanonicalSession;
  available: ChatAgent[];
  pair?: AppLinkStatus;
  workbuddySession?: CanonicalSessionSummary;
  atChatEnd: boolean;
  onPair: () => void;
  onUpdate: (update: ChatUpdate) => void;
}

export function SharedComposer({ session, available, pair, workbuddySession, atChatEnd, onPair, onUpdate }: Props) {
  const shared = session.shared!;
  const uid = session.uid;
  const [agent, setAgent] = useState<DesktopAgent>(shared.selected);
  const [mode, setMode] = useState<'app' | 'desktop' | 'cli'>('app');
  const [connection, setConnection] = useState<DirectStatus>();
  const [choice, setChoice] = useState<{ link: string; model: string }>();
  const isWb = agent === 'workbuddy';
  const direct = mode === 'app' && !isWb;
  const desktop = mode === 'desktop' || isWb;
  const [openFailed, setOpenFailed] = useState(false);
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<AttachedImage[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [rules, setRules] = useState(shared.constraints ?? '');
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<ChatUpdate>();
  const [sending, setSending] = useState(false);
  const offset = useRef(shared.count);
  const revision = useRef(shared.toolRevision ?? 0);
  const version = useRef(0);
  const alive = useRef(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const running = snapshot?.running;
  const waiting = snapshot?.desktop;
  const delivery = snapshot?.direct;
  const busy = !!running || sending || !!waiting || !!delivery;
  const binding = isWb ? undefined : shared.bindings[agent];
  const failure = snapshot?.failure;
  const point = direct && pair && snapshot?.checkpoint?.linkId === pair.id ? snapshot.checkpoint : undefined;
  const successor = point?.agent === 'codex' ? 'antigravity' : 'codex';
  const resumeText = point && [chatNames[point.agent] + ' · ' + point.reason,
    '原始任务\n' + point.request, point.details, point.git && 'Git 工作区（含已有改动）\n' + point.git].filter(Boolean).join('\n\n');
  const ready = agent === 'codex' ? connection?.codex : agent === 'antigravity' ? connection?.online : true;
  const picking = direct && agent === 'antigravity' && !!pair;
  const model = picking && choice?.link === pair.id ? choice.model : undefined;
  const installed = direct ? !!pair && !!ready && (!model || connection?.modelSelection) : desktop || (!isWb && available.includes(agent));
  const target = isWb ? undefined : pair?.[agent];
  const wbPaired = Boolean(pair?.workbuddy);
  const wbFollowed = pair?.workbuddy ? `workbuddy:${pair.workbuddy.id}`
    : shared.followed?.find(u => u.startsWith('workbuddy:'))
      ?? (shared.sourceUid?.startsWith('workbuddy:') ? shared.sourceUid : undefined);
  const wbThoughtTier = workbuddySession?.thoughtLevel
    ? (effortZh[workbuddySession.thoughtLevel.toLowerCase()] ?? workbuddySession.thoughtLevel)
    : '';
  const lastModel = React.useMemo(() => {
    if (isWb) {
      if (workbuddySession?.model) return workbuddySession.model;
      for (let i = session.messages.length - 1; i >= 0; i--) {
        const m = session.messages[i];
        if (m.role !== 'assistant' || !m.model || m.mirrored) continue;
        if (m.authorAgent === 'workbuddy' || (wbFollowed && m.nativeOrigin === wbFollowed)) return m.model;
      }
      return;
    }
    if (!target) return;
    const origin = agent + ':' + target.id;
    let fallback: string | undefined;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i];
      if (m.role !== 'assistant' || !m.model || m.mirrored) continue;
      if (m.nativeOrigin === origin || (!m.nativeOrigin && !m.authorAgent && shared.sourceUid === origin)) {
        return m.model;
      }
      if (!fallback && m.authorAgent === agent) fallback = m.model;
    }
    return fallback;
  }, [session.messages, agent, isWb, wbFollowed, workbuddySession?.model, target?.id, shared.sourceUid]);
  const displayLastModel = React.useMemo(() => (lastModel ? formatModelFallback(lastModel) : null), [lastModel]);
  const refreshDirect = () => window.sessionHub.directStatus().then(s => {
    if (alive.current) setConnection(s);
  }).catch(e => setError(String(e)));
  const last = shared.lastRun;
  const dirty = rules !== (shared.constraints ?? '');

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
  }, [text]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  async function saveRules() {
    setSending(true);
    setError('');
    try {
      await window.sessionHub.saveConstraints(uid, rules);
      const update = await window.sessionHub.syncChat(uid, offset.current, revision.current);
      apply(update);
      setRules(update.shared.constraints ?? '');
      setEditing(false);
    } catch (e) { setError(String(e)); }
    finally { setSending(false); }
  }

  function apply(update: ChatUpdate) {
    if (!alive.current || update.uid !== uid || update.offset !== offset.current) return;
    if ((update.shared.toolRevision ?? 0) < revision.current) return;
    revision.current = update.shared.toolRevision ?? 0;
    offset.current = update.shared.count;
    if (update.desktop) {
      setMode('desktop');
      setAgent(update.desktop);
    } else if (update.direct) {
      setMode('app');
      setAgent(update.direct.agent);
    } else if (update.running) setMode('cli');
    setSnapshot(update);
    onUpdate(update);
  }

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (document.hidden && !running && !delivery) {
        if (alive.current) timer = setTimeout(poll, 3500);
        return;
      }
      const current = version.current;
      let delay = 2500;
      try {
        const update = await window.sessionHub.syncChat(uid, offset.current, revision.current);
        if (current === version.current && alive.current) {
          apply(update);
          if (update.direct || update.live?.length) delay = 850;
          if (update.running) {
            setAgent(update.running.agent);
            delay = 500;
          }
        }
      } catch (e) {
        if (alive.current) setError(String(e));
      }
      if (alive.current) timer = setTimeout(poll, delay);
    }
    const onVis = () => {
      if (!document.hidden && alive.current) {
        clearTimeout(timer);
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    if (running) timer = setTimeout(poll, 400);
    else void poll();
    return () => {
      alive.current = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
      version.current++;
    };
  }, [uid, !!running, !!delivery]);

  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreview('');
        setMenuOpen(false);
      }
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, []);

  useEffect(() => {
    if (!direct || !pair) return;
    void refreshDirect();
    const check = setInterval(refreshDirect, 3000);
    return () => clearInterval(check);
  }, [direct, pair?.id]);

  async function addImageFiles(files: File[]) {
    const imgs = files.filter(f => f.type.startsWith('image/'));
    if (!imgs.length) return;
    const room = Math.max(0, 6 - attachments.length);
    if (!room) {
      setError('单次最多附带 6 张图片。');
      return;
    }
    setAttaching(true);
    setError('');
    try {
      const saved: AttachedImage[] = [];
      for (const file of imgs.slice(0, room)) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('读取图片失败'));
          reader.readAsDataURL(file);
        });
        const item = await window.sessionHub.saveAttachment(uid, file.name || 'clipboard.png', dataUrl);
        saved.push(item);
      }
      if (alive.current && saved.length) {
        setAttachments(prev => [...prev, ...saved].slice(0, 6));
      }
    } catch (e) {
      if (alive.current) setError(String(e));
    } finally {
      if (alive.current) setAttaching(false);
    }
  }

  async function pickLocalImages() {
    setMenuOpen(false);
    const room = Math.max(0, 6 - attachments.length);
    if (!room) {
      setError('单次最多附带 6 张图片。');
      return;
    }
    setAttaching(true);
    setError('');
    try {
      const picked = await window.sessionHub.pickImages(uid);
      if (alive.current && picked.length) {
        setAttachments(prev => [...prev, ...picked].slice(0, 6));
      }
    } catch (e) {
      if (alive.current) setError(String(e));
    } finally {
      if (alive.current) setAttaching(false);
    }
  }

  async function send(reset = false) {
    const request = text.trim();
    const imagePaths = attachments.map(a => a.path);
    if ((!request && !imagePaths.length) || busy || attaching || !installed || dirty) return;
    version.current++;
    setSending(true);
    setError('');
    try {
      if (desktop) {
        const launched = await window.sessionHub.openDesktopChat(uid, agent, request, imagePaths.length ? imagePaths : undefined);
        setOpenFailed(!launched);
        const state = await window.sessionHub.syncChat(uid, offset.current, revision.current);
        version.current++;
        apply(state);
        setText('');
        setAttachments([]);
        return;
      }
      const update = direct && !isWb
        ? await window.sessionHub.sendDirect(uid, pair!.id, agent, request, offset.current, model || undefined, imagePaths.length ? imagePaths : undefined)
        : !isWb
          ? await window.sessionHub.sendChat(uid, agent, request, offset.current, reset, imagePaths.length ? imagePaths : undefined)
          : await window.sessionHub.syncChat(uid, offset.current, revision.current);
      if (!alive.current) return;
      version.current++;
      apply(update);
      setText('');
      setAttachments([]);
    } catch (e) {
      setError(String(e));
    } finally {
      setSending(false);
    }
  }

  function openPreview() {
    setMenuOpen(false);
    const imagePaths = attachments.map(a => a.path);
    if (direct) {
      const body = imagePaths.length
        ? `${text.trim() || '请查看附带图片'}\n\n[Hub 图片附件]\n${imagePaths.map(p => `- ${p}`).join('\n')}`
        : (text || '（待输入）');
      setPreview(directPrompt(body, shared.constraints) +
        (point && agent === successor ? '\n\n配对钩子可另外传入断点摘要\n' + resumeText : ''));
    } else {
      void window.sessionHub.previewChat(uid, agent, text, desktop, imagePaths.length ? imagePaths : undefined)
        .then(setPreview).catch(e => setError(String(e)));
    }
  }

  const behind = binding ? shared.count - binding.through : 0;
  const cliHint = isWb
    ? (wbPaired ? '已启用三端钩子 · 发送后复制并打开 WorkBuddy' : wbFollowed ? '复制增量上下文并打开 WorkBuddy' : '复制上下文并打开 WorkBuddy，回复自动回流')
    : desktop ? '复制后在官方应用粘贴发送' : !installed ? '需要安装并登录对应 CLI' :
    running ? (running.stopping ? '正在停止…' : chatNames[running.agent] + ' 正在处理…') :
    !binding ? (session.messageCount ? '首次连接同步智能摘要' : '开始对话') :
    behind ? '同步 ' + behind + ' 条新消息' : '沿用当前会话';

  const live = snapshot?.live?.find(item => item.agent === agent);
  const state = live && liveState(live, Date.now());
  const active = state && !state.attention;
  const progress = state?.label;
  const showingDetail = atChatEnd && delivery?.state === 'seen' && (state?.attention || state?.detail);
  const statusText = delivery
    ? delivery.state === 'seen' ? progress ?? (delivery.issue ? '待核对' : '等待进度')
      : delivery.state === 'queued' ? '已排队'
      : delivery.state === 'unknown' ? '待核对' : '投递中'
    : progress ?? (!connection ? '检测中'
    : ready ? (agent === 'codex' ? '可投递' : '已连接') : '未连接');
  const statusTone = delivery && delivery.state !== 'seen' ? 'warn' : active ? 'ok'
    : delivery || live ? 'warn' : !connection ? 'neutral' : ready ? 'ok' : 'error';

  const canSend = (Boolean(text.trim()) || attachments.length > 0) && !busy && !attaching && installed && !dirty;

  return <div className="composer-dock">
    <div className="composer-inner">
      {editing && <div className="floating-card work-panel">
        <div className="floating-card-head">
          <strong>固定目标与约束</strong>
          <span className="floating-card-sub">随每次提问自动附带，不被压缩</span>
        </div>
        {last && <div className="work-facts">
          {last.writes.length > 0 && <div>写入涉及：{last.writes.join('、')}</div>}
          {last.git && <div>Git 现场：{last.git.join('、') || '干净'}</div>}
          {shared.lastTest && <div>{shared.lastTest}</div>}
          {last.error && <div className="run-error">{last.error}</div>}
        </div>}
        <textarea maxLength={3000} rows={2} aria-label="固定约束" placeholder="例如：禁止修改旧接口、优先保持最小改动…"
          value={rules} disabled={busy} onChange={e => setRules(e.target.value)} />
        <div className="work-actions">
          <span>{rules.length} / 3000</span>
          <button className="subtle-btn" disabled={busy} onClick={() => {setRules(shared.constraints ?? ''); setEditing(false);}}>取消</button>
          <button className="send-circle-btn compact" disabled={busy || !dirty} onClick={() => void saveRules()}>保存约束</button>
        </div>
      </div>}

      {picking && connection?.online && !connection.modelSelection && !busy && <div className="floating-card notice-card">
        <CircleAlert size={15} className="notice-icon warn" />
        <div className="notice-body">
          <strong>直连组件需要更新以支持选模</strong>
          <span>更新后请在 Antigravity → Automations 重新开启 Session Hub Direct。</span>
        </div>
        <button className="subtle-btn" onClick={() => void window.sessionHub.installDirect()
          .then(refreshDirect).catch(e => setError(String(e)))}>更新组件</button>
      </div>}

      {direct && pair && !delivery && connection && !ready && <div className="floating-card notice-card">
        <CircleAlert size={15} className="notice-icon warn" />
        <div className="notice-body">
          <strong>{agent === 'codex' ? 'Codex 暂不可投递' : 'Antigravity 直连未开启'}</strong>
          <span>{agent === 'codex'
            ? '未找到支持 queue 的 Codex，请检查桌面版安装。'
            : connection.installed
              ? '请在 Antigravity → Automations 开启 Session Hub Direct。'
              : '首次直连需安装本地组件，并在 Automations 启用。'}</span>
        </div>
        {agent === 'antigravity' && !connection.installed && <button className="send-circle-btn compact install-direct" onClick={() =>
          void window.sessionHub.installDirect().then(refreshDirect).catch(e => setError(String(e)))}>安装组件</button>}
      </div>}

      {delivery && <div className={showingDetail ? 'delivery-controls' :
        `floating-card notice-card delivery-status ${delivery.issue || state?.attention ? 'is-warn' : ''}`} role="status">
        {showingDetail ? <span>停止等待不会中止原生任务。</span> : <>
          <span className={`health-dot ${delivery.issue ? 'error' : active ? 'ready' : 'pending'}`} />
          <div className="notice-body">
            <strong>{chatNames[delivery.agent]} · {statusText}</strong>
            <span>{delivery.issue || '停止等待不会中止原生任务。'}</span>
          </div>
          {pair && <button className="subtle-btn" onClick={() => void window.sessionHub.openDirect(uid, pair.id, delivery.agent)
            .catch(e => setError(String(e)))}>{delivery.agent === 'codex' ? '打开会话' : '打开 App'}</button>}
        </>}
        <button className="subtle-btn" onClick={async () => {
          try {
            await window.sessionHub.dismissDirect(uid, delivery.id);
            apply(await window.sessionHub.syncChat(uid, offset.current, revision.current));
          } catch (e) { setError(String(e)); }
        }}>{delivery.state === 'seen' || !delivery.observed ? '保存断点并停止等待' : '停止等待'}</button>
      </div>}

      {waiting && <div className="floating-card notice-card is-warn" role="status">
        <CircleAlert size={15} className="notice-icon warn" />
        <div className="notice-body">
          <strong>{openFailed ? '内容已复制，请手动打开应用' : `等待 ${chatNames[waiting]} 本地回复`}</strong>
          <span>{waiting === 'workbuddy' && wbFollowed
            ? '请在已关联的 WorkBuddy 对话中按 ⌘V 回车发送，Hub 将自动匹配并合并回复。'
            : `请在同项目的 ${chatNames[waiting]} 对话粘贴发送，Hub 将自动匹配合并。`}</span>
        </div>
        <button className="subtle-btn" onClick={async () => {
          try {
            await window.sessionHub.cancelDesktopChat(uid);
            apply(await window.sessionHub.syncChat(uid, offset.current, revision.current));
          } catch (e) { setError(String(e)); }
        }}>停止等待</button>
      </div>}

      {point && !busy && <div className="floating-card notice-card resume-notice" role="status">
        <RotateCcw size={15} className="notice-icon warn" />
        <div className="notice-body">
          <strong>{chatNames[point.agent]} · {point.reason}</strong>
          <span>已自动保存执行断点，切到 {chatNames[successor]} 即可接着完成。</span>
        </div>
        <div className="resume-actions">
          <button className="subtle-btn" onClick={() => setPreview(resumeText!)}>查看断点</button>
          <button className="send-circle-btn compact" disabled={agent === successor && !!text.trim()} onClick={() => {
            setAgent(successor);
            if (!text.trim()) setText('继续');
            setError('');
          }}>{agent === successor ? '填入「继续」' : '切到 ' + chatNames[successor] + ' 继续'}</button>
        </div>
      </div>}

      {!waiting && (error || shared.warning || (failure && !point)) && <div className="floating-card notice-card is-warn" role="alert">
        <CircleAlert size={15} className="notice-icon warn" />
        <div className="notice-body">
          <span>{error || shared.warning || failure?.error}</span>
        </div>
        {failure && !busy && <button className="subtle-btn" onClick={() => {
          setText(failure.request);
          setError('');
        }}>恢复输入</button>}
        {mode === 'cli' && failure && binding && !busy && <button className="subtle-btn" disabled={!text.trim() || dirty}
          onClick={() => void send(true)}>重连并发送</button>}
        {(error || (failure && !point)) && !busy && <button
          type="button"
          className="ghost-icon-btn notice-close-btn"
          aria-label="关闭提示"
          title="关闭提示"
          onClick={async () => {
            setError('');
            if (failure && !point) {
              try {
                await window.sessionHub.clearFailure(uid);
                apply(await window.sessionHub.syncChat(uid, offset.current, revision.current));
              } catch (e) { setError(String(e)); }
            }
          }}
        ><X size={14} /></button>}
      </div>}

      <div
        className={`composer-box ${dragging ? 'drag-over' : ''}`}
        onDragOver={e => {
          if (Array.from(e.dataTransfer.items).some(i => i.kind === 'file')) {
            e.preventDefault();
            if (!dragging) setDragging(true);
          }
        }}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={e => {
          e.preventDefault();
          setDragging(false);
          const files = Array.from(e.dataTransfer.files);
          if (files.length) void addImageFiles(files);
        }}
      >
        {attachments.length > 0 && (
          <div className="composer-attachments" aria-label="已附带的图片">
            {attachments.map((img, i) => (
              <div key={img.path} className="composer-attach-item">
                <img src={img.previewUrl} alt={img.name} className="composer-attach-thumb" />
                <button
                  type="button"
                  className="composer-attach-remove"
                  aria-label={`移除图片 ${img.name}`}
                  title="移除图片"
                  disabled={sending}
                  onClick={() => setAttachments(prev => prev.filter((_, idx) => idx !== i))}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          className="composer-input shared-input"
          aria-label="统一会话消息"
          rows={1}
          placeholder={isWb
            ? (wbPaired
              ? '和 WorkBuddy 一起工作（已启用双向钩子 · 发送后复制并打开 WorkBuddy）'
              : '和 WorkBuddy 一起工作（发送后自动复制并打开 WorkBuddy）')
            : direct ? `和 ${chatNames[agent]} 一起工作（支持粘贴或拖入图片）`
            : desktop ? '输入要带到官方桌面端的消息…' : `发给 ${chatNames[agent]}（CLI）…`}
          disabled={sending}
          value={text}
          onChange={e => setText(e.target.value)}
          onPaste={e => {
            const items = Array.from(e.clipboardData?.items ?? []);
            const files = items.filter(i => i.type.startsWith('image/')).map(i => i.getAsFile()).filter((f): f is File => Boolean(f));
            if (files.length) {
              e.preventDefault();
              void addImageFiles(files);
            }
          }}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="composer-toolbar">
          <div className="composer-left">
            <div className="composer-menu-wrap" ref={menuRef}>
              <button
                type="button"
                className={`composer-plus-btn ${menuOpen ? 'open' : ''}`}
                aria-label="更多操作与发送模式"
                aria-expanded={menuOpen}
                title="约束、发送模式与预览"
                disabled={busy}
                onClick={() => setMenuOpen(v => !v)}
              >
                <Plus size={16} strokeWidth={2} />
                {(shared.constraints || dirty) && <span className="icon-active-dot" />}
              </button>

              {menuOpen && <div className="composer-popover" role="menu">
                <button type="button" className="popover-item" disabled={busy || attaching || attachments.length >= 6} onClick={() => void pickLocalImages()}>
                  <ImagePlus size={14} />
                  <span>添加图片附件</span>
                  {attachments.length > 0 && <span className="popover-tag">{attachments.length}/6</span>}
                </button>
                <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); setEditing(v => !v); }}>
                  <Pin size={14} />
                  <span>{editing ? '收起固定约束' : shared.constraints ? '编辑固定约束' : '添加固定约束'}</span>
                  {shared.constraints && <span className="popover-tag">已设</span>}
                </button>
                <button type="button" className="popover-item" disabled={dirty || (direct && !pair)} onClick={openPreview}>
                  <Eye size={14} />
                  <span>预览本次发送内容</span>
                </button>
                {direct && !isWb && pair && target && (
                  <button type="button" className="popover-item" onClick={() => {
                    setMenuOpen(false);
                    void window.sessionHub.openDirect(uid, pair.id, agent).catch(e => setError(String(e)));
                  }}>
                    <ExternalLink size={14} />
                    <span>{agent === 'codex' ? '在 Codex 打开会话 / 切模型' : '打开 Antigravity 原生 App'}</span>
                  </button>
                )}
                {isWb && pair && !wbPaired && (
                  <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onPair(); }}>
                    <ExternalLink size={14} />
                    <span>在 App 互通中接入 WorkBuddy 钩子</span>
                  </button>
                )}
                {direct && !pair && (
                  <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onPair(); }}>
                    <ExternalLink size={14} />
                    <span>配对已有原生会话</span>
                  </button>
                )}
                <div className="popover-divider" />
                <div className="popover-section-label">发送方式</div>
                {(['app', 'cli', 'desktop'] as const).map(m => (
                  <button
                    key={m}
                    type="button"
                    className={`popover-item ${mode === m ? 'active' : ''}`}
                    onClick={() => {
                      if (m === 'cli' && (isWb || !available.includes(agent)) && available.length) setAgent(available[0]);
                      setMode(m);
                      setError('');
                      setMenuOpen(false);
                    }}
                  >
                    <span className="popover-check">{mode === m ? <Check size={13} /> : null}</span>
                    <span>{modeLabels[m]}</span>
                  </button>
                ))}
              </div>}
            </div>

            <button
              type="button"
              className="composer-plus-btn"
              aria-label="添加图片"
              title="添加图片（也支持 ⌘V 粘贴或拖拽图片）"
              disabled={busy || attaching || attachments.length >= 6}
              onClick={() => void pickLocalImages()}
            >
              <ImagePlus size={15} strokeWidth={1.9} />
            </button>

            <div className="agent-inline-group" role="group" aria-label="目标 Agent">
              {agents.map(id => (
                <button
                  key={id}
                  type="button"
                  className={`agent-inline-btn ${id === agent ? 'selected' : ''}`}
                  title={id === 'workbuddy'
                    ? (wbPaired
                      ? `已接入三端钩子互通 · ${pair!.workbuddy!.title} · ${pair!.workbuddy!.id.slice(-6)}`
                      : wbFollowed
                        ? `已关联 WorkBuddy 会话 · ${wbFollowed.slice(-6)}（可在 App 互通升级为三端双向钩子）`
                        : '发送后自动复制上下文并打开 WorkBuddy，回复自动同步回来')
                    : direct ? (pair?.[id] ? `${pair[id].title} · ${pair[id].id.slice(-6)}` : '配对后直连')
                    : desktop ? '在官方桌面端继续'
                    : available.includes(id) ? shared.bindings[id]?.nativeId ?? '首次发送时建立连接' : '未找到 CLI'}
                  aria-pressed={id === agent}
                  disabled={busy || (mode === 'cli' && (id === 'workbuddy' || !available.includes(id)))}
                  onClick={() => setAgent(id)}
                >
                  <AgentBrandIcon agent={id} size={14} />
                  <span>{chatNames[id]}</span>
                </button>
              ))}
            </div>

            {mode !== 'app' && !isWb && (
              <button type="button" className="quiet-chip" onClick={() => setMenuOpen(v => !v)} title="切换发送方式">
                {mode === 'cli' ? 'CLI' : '手动复制'}
              </button>
            )}
            {(shared.constraints || dirty) && (
              <button
                type="button"
                className={`quiet-chip ${dirty ? 'warn' : 'accent'}`}
                onClick={() => setEditing(v => !v)}
                title="查看或编辑固定约束"
              >
                <Pin size={11} />
                <span>{dirty ? '约束待保存' : '已设约束'}</span>
              </button>
            )}
            {direct && !pair && (
              <button type="button" className="quiet-chip accent" onClick={onPair}>
                配对原生会话
              </button>
            )}
          </div>

          <div className="composer-right">
            {direct && !isWb && pair && target && (
              <div className="composer-model-slot">
                <span className={`health-dot ${statusTone === 'ok' ? 'ready' : statusTone === 'error' ? 'error' : 'pending'}`} title={statusText} />
                {picking && (connection?.modelSelection || model || delivery?.model) ? (
                  <ModelPicker
                    value={delivery ? delivery.model ?? '' : model ?? ''}
                    activeModel={lastModel}
                    disabled={busy}
                    onChange={value => setChoice({ link: pair.id, model: value })}
                  />
                ) : (
                  <button
                    type="button"
                    className="composer-model-btn"
                    title={agent === 'codex'
                      ? `${displayLastModel ? `正在使用：${displayLastModel.full}（${lastModel}）· ` : ''}跟随 Codex 原生设置（${statusText}）· 点击打开 Codex 切换模型`
                      : `${displayLastModel ? `正在使用：${displayLastModel.full}（${lastModel}）· ` : ''}跟随 Antigravity（${statusText}）· 点击打开 Antigravity`}
                    onClick={() => void window.sessionHub.openDirect(uid, pair.id, agent).catch(e => setError(String(e)))}
                  >
                    {displayLastModel && <ModelBrandIcon label={displayLastModel.family} size={13} />}
                    <span className="model-trigger-name">{displayLastModel ? displayLastModel.family : (agent === 'codex' ? '跟随 Codex' : '跟随 App')}</span>
                    {displayLastModel?.tier && <span className="model-trigger-tier">{displayLastModel.tier}</span>}
                    {displayLastModel && <span className="model-follow-tag">跟随 App</span>}
                  </button>
                )}
              </div>
            )}
            {isWb && (
              <div className="composer-model-slot">
                <span
                  className={`health-dot ${wbPaired ? (pair?.status.workbuddy?.error ? 'error' : 'ready') : wbFollowed ? 'ready' : 'pending'}`}
                  title={wbPaired
                    ? (pair?.status.workbuddy?.error || 'WorkBuddy 双向钩子已接入')
                    : wbFollowed ? '已跟进 WorkBuddy 原会话（可在 App 互通升级为三端钩子）' : '发送后自动匹配 WorkBuddy 回复'}
                />
                <button
                  type="button"
                  className="composer-model-btn"
                  title={`${displayLastModel ? `正在使用：${displayLastModel.full}${wbThoughtTier ? ` (${wbThoughtTier})` : ''}（${lastModel}）· ` : ''}跟随 WorkBuddy 原生设置 · 点击打开 WorkBuddy 切换模型`}
                  onClick={() => void window.sessionHub.openDesktopApp('workbuddy').catch(e => setError(String(e)))}
                >
                  <ModelBrandIcon label={displayLastModel ? displayLastModel.family : 'workbuddy'} size={13} />
                  <span className="model-trigger-name">{displayLastModel ? displayLastModel.family : '跟随 WorkBuddy'}</span>
                  {(wbThoughtTier || displayLastModel?.tier) && <span className="model-trigger-tier">{wbThoughtTier || displayLastModel?.tier}</span>}
                  {displayLastModel && <span className="model-follow-tag">跟随 App</span>}
                </button>
              </div>
            )}
            {!direct && !isWb && <span className="composer-quiet-hint" role="status">{cliHint}</span>}

            {running ? (
              <button
                type="button"
                className="send-icon-circle stop-chat"
                disabled={running.stopping}
                aria-label="停止运行"
                title="停止当前任务"
                onClick={() => void window.sessionHub.stopChat(uid).catch(e => setError(String(e)))}
              >
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className={`send-icon-circle ${canSend ? 'ready' : ''}`}
                disabled={!canSend}
                aria-label={desktop ? '复制并打开' : '发送消息'}
                title={desktop ? '复制并打开官方 App' : '发送（Enter）'}
                onClick={() => void send()}
              >
                {desktop ? <ExternalLink size={15} /> : <ArrowUp size={16} strokeWidth={2.2} />}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>

    {preview && <div className="modal-backdrop" onClick={() => setPreview('')}>
      <div className="doc-modal-card" role="dialog" aria-label="同步预览" onClick={e => e.stopPropagation()}>
        <div className="doc-modal-header">
          <div>
            <div className="doc-modal-title">{preview === resumeText ? '已保存的断点' : '发给 ' + chatNames[agent] + (direct ? ' · ' + (model || '跟随 App') : '')} · 约 {preview.length.toLocaleString()} 字</div>
            <div className="doc-modal-path">{preview === resumeText ? '在配对的另一端继续时，由已启用的钩子传入摘要。' : direct ? '发送到 ' + target?.title + '。已启用的原生钩子可另外补充上下文。' : desktop ? '桌面端使用独立接力包，长内容会复制为本地文件引用。请保留开头的同步标记。' : '仅显示本次新增输入。发送前会再次同步，超长内容可通过本地文件传递。'}</div>
          </div>
          <button className="ghost-icon-btn" aria-label="关闭" onClick={() => setPreview('')}><X size={15} /></button>
        </div>
        <div className="doc-modal-body chat-progress">{preview}</div>
      </div>
    </div>}
  </div>;
}
