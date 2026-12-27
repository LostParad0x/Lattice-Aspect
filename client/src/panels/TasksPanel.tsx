import { moduleOn } from '../modules';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Bell, BellPlus, CheckSquare, ChevronDown, Eye, EyeOff, FileText, FolderKanban, Globe, Link2, MessageSquare, MoreHorizontal, Plus, Square, SquareCheckBig, StickyNote, Trash2, X } from 'lucide-react';
import type { PanelProps } from './types';
import { wsApi, type TaskItem, type TaskItemInput, type TaskList, type TaskRef } from '../workspaces/api';
import { dock } from '../workspaces/dock';
import { useLiveProjects } from '../workspaces/hooks';
import { openMenu, openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { shellNavigator, useApp } from '../store';
import { relTime } from '../components/ui';
import { announce, onChange } from './bus';
import { baseName, openerFor } from './fileKinds';
import { localInputValue, reminderChoices, reminderLabel } from './reminders';

/**
 * Tasks: optional checklists kept by Agentic OS, each optionally tied to a project. An item can point at a project,
 * a file, a conversation, a note or a web page; following it opens that in its panel (it never starts or sends
 * anything). An item can also carry a reminder (2026-10-27), which the desktop app shows as a Windows notification
 * when its time comes, unless the item is done. Every change is one small operation applied to the list as it is in
 * the service, so two windows can tick items at the same time without one undoing the other.
 */

type Op = (items: TaskItem[]) => TaskItem[];
// remindAt is always sent, null when there is none, so removing a reminder reaches the service
const toInput = (items: TaskItem[]): TaskItemInput[] => items.map(({ id, text, done, ref, createdAt, doneAt, remindAt }) => ({ id, text, done, ...(ref ? { ref } : {}), createdAt, ...(doneAt ? { doneAt } : {}), remindAt: remindAt ?? null }));
const tmpId = () => `item_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;

export default function TasksPanel({ params, setParams, context, visible, panelId }: PanelProps) {
  const listId = typeof params.listId === 'string' ? params.listId : undefined;
  const [lists, setLists] = useState<TaskList[]>();
  const [error, setError] = useState<string>();
  const [scope, setScope] = useState<'project' | 'all'>(context.projectId ? 'project' : 'all');
  const projects = useLiveProjects();
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);
  const rootEl = useRef<HTMLDivElement>(null);
  const effScope = context.projectId ? scope : 'all';

  const load = useCallback(async () => {
    try {
      const r = await wsApi.lists(effScope === 'project' && context.projectId ? { projectId: context.projectId } : {});
      setLists(r.lists);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [effScope, context.projectId]);
  useEffect(() => void load(), [load]);
  useEffect(() => onChange('tasks', (origin) => origin !== panelId && void load()), [load, panelId]);
  useEffect(() => {
    if (!visible) return;
    const t = window.setInterval(() => document.visibilityState === 'visible' && void load(), 15_000);
    return () => window.clearInterval(t);
  }, [visible, load]);

  const current = lists?.find((l) => l.id === listId) ?? (listId ? undefined : lists?.[0]);

  const newList = async () => {
    const r = await ask({ title: 'New checklist', input: { label: 'Title', placeholder: 'Before the release', required: true }, confirmLabel: 'Create', doc: rootEl.current?.ownerDocument });
    if (!r.ok || !r.value) return;
    try {
      const l = await wsApi.createList({ title: r.value.trim(), projectId: effScope === 'project' ? (context.projectId ?? null) : null });
      setLists((ls) => [l, ...(ls ?? [])]);
      setParams({ listId: l.id });
      announce('tasks', panelId);
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };

  /** Applies one operation; if another window changed the list meanwhile, the same operation is applied to theirs. */
  const apply = useCallback(
    async (list: TaskList, op: Op, patch: { title?: string; projectId?: string | null } = {}) => {
      const optimistic: TaskList = { ...list, ...patch, items: op(list.items) };
      setLists((ls) => ls?.map((l) => (l.id === list.id ? optimistic : l)));
      let base = list;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const next = await wsApi.updateList(base.id, base.revision, { ...patch, items: toInput(op(base.items)) });
          setLists((ls) => ls?.map((l) => (l.id === next.id ? next : l)));
          announce('tasks', panelId);
          return;
        } catch (err) {
          const e = err as { status?: number; payload?: { current?: TaskList }; message?: string };
          if (e.status === 409 && e.payload?.current) {
            base = e.payload.current;
            continue;
          }
          toast(e.message ?? 'The checklist could not be saved.', 'danger');
          void load();
          return;
        }
      }
      toast('The checklist kept changing in another window; showing the latest.', 'warn');
      void load();
    },
    [load, panelId, toast],
  );

  const removeList = async (l: TaskList) => {
    const r = await ask({ title: `Delete “${l.title}”?`, message: `${l.items.length} item${l.items.length === 1 ? '' : 's'} go with it. This cannot be undone.`, confirmLabel: 'Delete checklist', danger: true, doc: rootEl.current?.ownerDocument });
    if (!r.ok) return;
    try {
      await wsApi.deleteList(l.id, l.revision);
      setLists((ls) => ls?.filter((x) => x.id !== l.id));
      setParams({ listId: undefined });
      announce('tasks', panelId);
    } catch (err) {
      toast((err as Error).message, 'danger');
      void load();
    }
  };

  const listMenu = (el: HTMLElement) => {
    const entries: MenuEntry[] = [
      ...(lists ?? []).map((l) => ({ id: l.id, label: l.title, hint: `${l.items.filter((i) => !i.done).length} open`, checked: l.id === current?.id, onSelect: () => setParams({ listId: l.id }) })),
      ...(lists?.length ? (['separator'] as MenuEntry[]) : []),
      { id: 'new', label: 'New checklist…', icon: <Plus size={13} />, onSelect: () => void newList() },
    ];
    openMenuAt(el, entries, 'Checklists');
  };

  const projectName = (id: string | null) => (id ? projects.find((p) => p.id === id)?.name : undefined);
  return (
    <div className="sw-fill sw-tasks" ref={rootEl}>
      <div className="sw-ph tk-head">
        <CheckSquare size={14} aria-hidden />
        <button className="ex-root" onClick={(e) => listMenu(e.currentTarget)} aria-label={`Checklist: ${current?.title ?? 'none'}. Change`}>
          <span>{current?.title ?? (lists ? 'No checklist' : 'Loading…')}</span>
          <ChevronDown size={11} aria-hidden />
        </button>
        <span className="grow" />
        {context.projectId ? (
          <div className="nt-scope compact" role="radiogroup" aria-label="Which checklists">
            <button role="radio" aria-checked={effScope === 'project'} className={effScope === 'project' ? 'on' : ''} onClick={() => setScope('project')} title={`Checklists for ${projectName(context.projectId) ?? 'this project'}`}>
              Project
            </button>
            <button role="radio" aria-checked={effScope === 'all'} className={effScope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>
              All
            </button>
          </div>
        ) : null}
        <button className="sw-icon-btn" onClick={() => void newList()} title="New checklist" aria-label="New checklist">
          <Plus size={14} />
        </button>
      </div>
      {error ? <p className="sw-quiet err">{error}</p> : null}
      {lists && !lists.length ? (
        <div className="sw-panel-unavailable">
          <CheckSquare size={20} aria-hidden />
          <p>{effScope === 'project' ? 'No checklists for this project yet.' : 'No checklists yet.'} Checklists are optional: use them for steps you want to tick off, linked to files, conversations or notes.</p>
          <button className="btn sm primary" onClick={() => void newList()}>
            <Plus size={12} /> New checklist
          </button>
        </div>
      ) : null}
      {current ? <ListView key={current.id} panelId={panelId} list={current} apply={apply} onDelete={() => void removeList(current)} projectName={projectName} contextProject={context.projectId} /> : null}
    </div>
  );
}

function ListView({ panelId, list, apply, onDelete, projectName, contextProject }: { panelId: string; list: TaskList; apply: (l: TaskList, op: Op, patch?: { title?: string; projectId?: string | null }) => Promise<void>; onDelete: () => void; projectName: (id: string | null) => string | undefined; contextProject?: string }) {
  // reminders are the Notifications module's (upgrade plan 5.2): none is offered or shown while it is off, since none would come
  const reminders = moduleOn('notifications');
  const [text, setText] = useState('');
  const [showDone, setShowDone] = useState(true);
  const [editing, setEditing] = useState<string>();
  const [editText, setEditText] = useState('');
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const projects = useLiveProjects();
  const rootEl = useRef<HTMLDivElement>(null);
  const open = list.items.filter((i) => !i.done).length;
  const items = useMemo(() => (showDone ? list.items : list.items.filter((i) => !i.done)), [list.items, showDone]);

  const add = () => {
    const t = text.trim();
    if (!t) return;
    const item: TaskItem = { id: tmpId(), text: t.slice(0, 2000), done: false, createdAt: new Date().toISOString() };
    setText('');
    void apply(list, (its) => [...its, item]);
  };
  const toggle = (id: string) => void apply(list, (its) => its.map((i) => (i.id === id ? { ...i, done: !i.done } : i)));
  const remove = (id: string) => void apply(list, (its) => its.filter((i) => i.id !== id));
  const move = (id: string, by: number) =>
    void apply(list, (its) => {
      const i = its.findIndex((x) => x.id === id);
      const j = i + by;
      if (i < 0 || j < 0 || j >= its.length) return its;
      const next = [...its];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });
  const setRef = (id: string, ref: TaskRef | undefined) => void apply(list, (its) => its.map((i) => (i.id === id ? { ...i, ...(ref ? { ref } : { ref: undefined }) } : i)));
  const setReminder = (id: string, remindAt: string | undefined) => void apply(list, (its) => its.map((i) => (i.id === id ? { ...i, remindAt } : i)));
  const pickReminder = async (item: TaskItem) => {
    const r = await ask({ title: 'Remind me', message: 'Windows shows a notification at this time, unless the item is done by then.', input: { label: 'When', type: 'datetime-local', initial: localInputValue(item.remindAt ? new Date(item.remindAt) : new Date(Date.now() + 60 * 60 * 1000)), required: true }, confirmLabel: 'Set reminder', doc: rootEl.current?.ownerDocument });
    if (!r.ok || !r.value) return;
    const at = new Date(r.value);
    if (!Number.isFinite(at.getTime())) return toast('That is not a date and time.', 'warn');
    if (at.getTime() <= Date.now()) return toast('Pick a time that has not passed yet.', 'warn');
    setReminder(item.id, at.toISOString());
  };
  const reminderEntries = (item: TaskItem): MenuEntry[] => {
    const now = new Date();
    return [
      // the label names the day; beside it, the time (and the weekday for next week)
      ...reminderChoices(now).map((c) => ({ id: `remind-${c.id}`, label: c.label, hint: c.id === 'week' ? reminderLabel(c.at, now) : c.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), onSelect: () => setReminder(item.id, c.at.toISOString()) })),
      { id: 'remind-pick', label: 'Pick a date and time…', onSelect: () => void pickReminder(item) },
      ...(item.remindAt ? (['separator', { id: 'remind-clear', label: 'Remove the reminder', danger: true, onSelect: () => setReminder(item.id, undefined) }] as MenuEntry[]) : []),
    ];
  };
  const reminderMenu = (item: TaskItem, el: HTMLElement) => openMenuAt(el, [{ heading: item.remindAt ? `Reminder: ${reminderLabel(new Date(item.remindAt), new Date())}` : 'Remind me' }, ...reminderEntries(item)], 'Reminder');
  const commitEdit = () => {
    const id = editing;
    const t = editText.trim();
    setEditing(undefined);
    if (!id || !t) return;
    void apply(list, (its) => its.map((i) => (i.id === id ? { ...i, text: t.slice(0, 2000) } : i)));
  };

  const linkMenu = (item: TaskItem, el: HTMLElement) => {
    const ws = dock.workspaceOf(panelId);
    const panels = ws ? Object.values(ws.panels) : [];
    const editor = panels.find((p) => p.type === 'editor' && typeof p.params.root === 'string' && typeof p.params.path === 'string');
    const convo = panels.find((p) => p.type === 'conversation' && typeof p.params.sessionKey === 'string');
    const note = panels.find((p) => p.type === 'notes' && typeof p.params.noteId === 'string');
    const proj = list.projectId ?? contextProject;
    const entries: MenuEntry[] = [
      { heading: 'Link this item to' },
      ...(proj ? [{ id: 'proj', label: `Project: ${projectName(proj) ?? 'this project'}`, icon: <FolderKanban size={13} />, onSelect: () => setRef(item.id, { kind: 'project', id: proj, label: projectName(proj) }) }] : []),
      ...(editor ? [{ id: 'file', label: `File: ${baseName(String(editor.params.path))}`, icon: <FileText size={13} />, onSelect: () => setRef(item.id, { kind: 'file', id: `${editor.params.root}::${editor.params.path}`, label: baseName(String(editor.params.path)) }) }] : []),
      ...(convo ? [{ id: 'session', label: 'The open conversation', icon: <MessageSquare size={13} />, onSelect: () => setRef(item.id, { kind: 'session', id: String(convo.params.sessionKey), label: 'Conversation' }) }] : []),
      ...(note ? [{ id: 'note', label: 'The open note', icon: <StickyNote size={13} />, onSelect: () => setRef(item.id, { kind: 'note', id: String(note.params.noteId), label: 'Note' }) }] : []),
      {
        id: 'url',
        label: 'A web address…',
        icon: <Globe size={13} />,
        onSelect: async () => {
          const r = await ask({ title: 'Link to a web page', input: { label: 'Address', placeholder: 'https://', required: true }, confirmLabel: 'Link', doc: rootEl.current?.ownerDocument });
          if (!r.ok || !r.value) return;
          const v = r.value.trim();
          if (!/^https?:\/\/\S+$/i.test(v)) return toast('Use a full web address (https://…).', 'warn');
          setRef(item.id, { kind: 'url', id: v.slice(0, 600), label: v.replace(/^https?:\/\//i, '').slice(0, 60) });
        },
      },
      ...(item.ref ? (['separator', { id: 'unlink', label: 'Remove the link', danger: true, onSelect: () => setRef(item.id, undefined) }] as MenuEntry[]) : []),
    ];
    openMenuAt(el, entries, 'Link');
  };

  const itemMenu = (item: TaskItem, at: { x: number; y: number }, doc: Document) => {
    const i = list.items.findIndex((x) => x.id === item.id);
    openMenu({
      x: at.x,
      y: at.y,
      doc,
      label: 'Item',
      entries: [
        { id: 'edit', label: 'Edit text', onSelect: () => (setEditing(item.id), setEditText(item.text)) },
        ...(item.done || !reminders ? [] : [{ id: 'remind', label: item.remindAt ? 'Reminder' : 'Remind me', icon: <Bell size={13} />, items: reminderEntries(item) }]),
        { id: 'up', label: 'Move up', icon: <ArrowUp size={13} />, hint: 'Alt+↑', disabled: i <= 0, onSelect: () => move(item.id, -1) },
        { id: 'down', label: 'Move down', icon: <ArrowDown size={13} />, hint: 'Alt+↓', disabled: i >= list.items.length - 1, onSelect: () => move(item.id, 1) },
        'separator',
        { id: 'delete', label: 'Delete item', icon: <Trash2 size={13} />, danger: true, onSelect: () => remove(item.id) },
      ],
    });
  };

  const more = (el: HTMLElement) =>
    openMenuAt(
      el,
      [
        { id: 'rename', label: 'Rename…', onSelect: async () => {
            const r = await ask({ title: 'Rename checklist', input: { label: 'Title', initial: list.title, required: true }, confirmLabel: 'Rename', doc: rootEl.current?.ownerDocument });
            if (r.ok && r.value?.trim()) void apply(list, (its) => its, { title: r.value.trim().slice(0, 200) });
          } },
        { id: 'project', label: 'Project', items: [{ id: 'p-none', label: 'No project', checked: !list.projectId, onSelect: () => void apply(list, (its) => its, { projectId: null }) }, 'separator', ...projects.map((p) => ({ id: `p-${p.id}`, label: p.name, checked: list.projectId === p.id, onSelect: () => void apply(list, (its) => its, { projectId: p.id }) }))] },
        { id: 'clear', label: 'Remove done items', disabled: !list.items.some((i) => i.done), onSelect: () => void apply(list, (its) => its.filter((i) => !i.done)) },
        'separator',
        { id: 'delete', label: 'Delete checklist…', icon: <Trash2 size={13} />, danger: true, onSelect: onDelete },
      ],
      'Checklist',
    );

  return (
    <div className="tk-list" ref={rootEl}>
      <div className="tk-sub">
        <span className="faint">
          {open} open · {list.items.length - open} done{list.projectId ? ` · ${projectName(list.projectId) ?? 'project'}` : ''} · updated {relTime(list.updatedAt)}
        </span>
        <span className="grow" />
        <button className="sw-icon-btn" onClick={() => setShowDone((v) => !v)} aria-pressed={!showDone} title={showDone ? 'Hide done items' : 'Show done items'} aria-label="Show done items">
          {showDone ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>
        <button className="sw-icon-btn" onClick={(e) => more(e.currentTarget)} aria-label="Checklist actions" title="More">
          <MoreHorizontal size={14} />
        </button>
      </div>
      <ul className="tl-scroll tk-items" aria-label={list.title}>
        {items.map((it) => (
          <li
            key={it.id}
            className={`tk-item${it.done ? ' done' : ''}`}
            onContextMenu={(e) => (e.preventDefault(), itemMenu(it, { x: e.clientX, y: e.clientY }, e.currentTarget.ownerDocument))}
            onKeyDown={(e) => {
              if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !editing) {
                e.preventDefault();
                move(it.id, e.key === 'ArrowUp' ? -1 : 1);
              }
            }}
          >
            <button className="tk-check" role="checkbox" aria-checked={it.done} onClick={() => toggle(it.id)} aria-label={it.done ? `Mark “${it.text}” not done` : `Mark “${it.text}” done`}>
              {it.done ? <SquareCheckBig size={15} /> : <Square size={15} />}
            </button>
            {editing === it.id ? (
              <input
                className="input tk-edit"
                autoFocus
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitEdit();
                  else if (e.key === 'Escape') setEditing(undefined);
                }}
                onBlur={commitEdit}
                aria-label="Item text"
              />
            ) : (
              <span className="tk-text" onDoubleClick={() => (setEditing(it.id), setEditText(it.text))} title={it.done && it.doneAt ? `Done ${relTime(it.doneAt)}` : undefined}>
                {it.text}
              </span>
            )}
            {it.ref ? <RefChip r={it.ref} from={panelId} /> : null}
            {it.remindAt && !it.done && reminders ? <ReminderChip at={it.remindAt} onOpen={(el) => reminderMenu(it, el)} /> : null}
            {it.done || !reminders ? null : (
              <button className="sw-icon-btn tk-act" onClick={(e) => reminderMenu(it, e.currentTarget)} aria-label={`Remind me about “${it.text}”`} title="Remind me with a Windows notification">
                <BellPlus size={12} />
              </button>
            )}
            <button className="sw-icon-btn tk-act" onClick={(e) => linkMenu(it, e.currentTarget)} aria-label="Link this item" title="Link to a project, file, conversation, note or page">
              <Link2 size={12} />
            </button>
            <button className="sw-icon-btn tk-act" onClick={() => remove(it.id)} aria-label={`Delete “${it.text}”`} title="Delete item">
              <X size={12} />
            </button>
          </li>
        ))}
        {!items.length ? <li className="tl-empty">{list.items.length ? 'Everything here is done.' : 'No items yet. Add the first below.'}</li> : null}
      </ul>
      <form
        className="tk-add"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Plus size={13} aria-hidden className="faint" />
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add an item and press Enter" aria-label="New item" maxLength={2000} />
      </form>
    </div>
  );
}

/** An item's reminder: when it comes (passed and not done shows as late); a click changes or removes it. */
function ReminderChip({ at, onOpen }: { at: string; onOpen: (el: HTMLElement) => void }) {
  const when = new Date(at);
  const late = when.getTime() <= Date.now();
  const label = reminderLabel(when, new Date());
  return (
    <button className={`tk-due${late ? ' late' : ''}`} onClick={(e) => onOpen(e.currentTarget)} title={late ? `The reminder was due ${label}` : `Windows reminds you ${label}`} aria-label={`Reminder ${label}${late ? ', due' : ''}. Change`}>
      <Bell size={11} aria-hidden /> <span>{label}</span>
    </button>
  );
}

/** Where an item points; following it opens that in its own panel (nothing is started or sent). */
function RefChip({ r, from }: { r: TaskRef; from: string }) {
  const toast = useApp((s) => s.toast);
  const follow = () => {
    const nav = shellNavigator();
    switch (r.kind) {
      case 'project':
        return nav ? nav.openProject(r.id) : dock.open('projects', { projectId: r.id });
      case 'session':
        return nav ? nav.openConversation(r.id) : dock.open('conversation', { sessionKey: r.id });
      case 'note':
        return dock.open('notes', { noteId: r.id }, { from });
      case 'url':
        return /^https?:\/\//i.test(r.id) ? dock.open('browser', { url: r.id, trusted: true }, { another: true, from }) : toast('That link is not a web address.', 'warn');
      case 'file': {
        const at = r.id.indexOf('::');
        if (at < 0) return toast('That file link is not readable.', 'warn');
        const root = r.id.slice(0, at);
        const path = r.id.slice(at + 2);
        return dock.open(openerFor(path), { root, path }, { from });
      }
    }
  };
  const Icon = r.kind === 'project' ? FolderKanban : r.kind === 'session' ? MessageSquare : r.kind === 'note' ? StickyNote : r.kind === 'url' ? Globe : FileText;
  return (
    <button className="tk-ref" onClick={follow} title={`Open ${r.kind === 'url' ? r.id : (r.label ?? r.kind)}`}>
      <Icon size={11} aria-hidden /> <span>{r.label ?? r.kind}</span>
    </button>
  );
}
