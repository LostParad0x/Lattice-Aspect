import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';
import '@fontsource-variable/inter';
import '@fontsource-variable/outfit';
import '@fontsource-variable/jetbrains-mono';
import '../../../styles/theme-tokens.css';
import '../../../styles/base.css';
import '../../../styles/app.css';
import '../../../styles/spatial.css';
import '../../../styles/tools.css';
import '../../../styles/spatial-theme.css';
import '../../../styles/ide.css';
import '../../../styles/ide-panels.css';
import '../../../styles/ide-identity.css';
import '../../../styles/ide-frame.css';
import '../../../styles/settings.css';
import '../../../styles/ide-depth.css';
import '../../../styles/ide-refine.css';
import '../../shared-projects.css';
import type { CollabConnectionView, CollabInvitationAnswer, CollabJoinPreview, CollabReachSummary } from '@shared/collab/api';
import { themeHosts } from '../../../themes/runtime';
import { Modal } from '../../../components/ui';
import { AUTO_INVITE, InviteBody, JoinBody, ReachNote, ShareBody } from '../../Dialogs';
import { SettingsForm, draftOf } from '../../ConnectionView';

/**
 * Test-only harness (package Z2): the Share and Join dialogs' main states, each with the answer the service gives in that
 * state (values invented, shapes from shared/collab/api.ts, documentation addresses), so the screenshots show the page's
 * handling of every answer without a service, an engine or a router. `?shot=<name>`.
 */
document.documentElement.setAttribute('data-shell', 'spatial');
themeHosts.start('main', () => null);

const noop = () => undefined;
const DEV = '12D3KooWQbvgkfo3hX6a3TzLqEbC4dk7GQ2yYF3J8mDx9nRZpWs1';
const PERSON = 'pid1_Xa8hK2mQ9vL4pR7tW1yC5nB3dF6gJ0sZ_uE-iO8kMlN';
const reach = (over: Partial<CollabReachSummary>): CollabReachSummary => ({ automatic: true, mapping: true, state: 'mapped', protocol: 'pcp', external: '/ip4/203.0.113.7/tcp/41844', reason: null, routerAddress: null, firewall: 'prompt', globalIpv6: 1, pinholes: 1, sameNetwork: 1, ...over });
// package Z3: real codes made by packInviteCode for 203.0.113.7:41844 (and 192.168.1.20:41844 beside it) and one secret
const CODE = '3JR0-E43T-6X01-081G-8186-0W40-J2MY';
const CODE_LOCAL = '5JR0-E43T-6X60-N00H-98VM-0410-6105-0R3G-G28A-W000';
const answer = (r: CollabReachSummary, local = false): CollabInvitationAnswer => ({
  invitationId: 'inv_3f1c', text: `lsi3.${'eyJ2IjozLCJwcm9qZWN0SWQiOiJzcF8'.repeat(30)}`, code: '4821 0937 5560', expiresAt: Date.now() + 15 * 60_000, role: 'contributor', route: 'auto',
  reachableAt: [`/ip4/203.0.113.7/tcp/41844/p2p/${DEV}`, `/ip4/192.168.1.20/tcp/41844/p2p/${DEV}`, `/ip6/2001:db8:4f2::20/tcp/41844/p2p/${DEV}`],
  rendezvous: false, connectionChanged: false, once: 'Shown this once.',
  link: `lattice-aspect://join/lsi4.EQGrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6uryUhXnUeK5d7XvU9qgYm3Lr1pUaG2kF8nZwQ4dT0sYxV7bJ3cH9eR2mN6fW5gK1zP8yA4uL0iO3jS7tX2vB6nQ9wE5rD1hF4kG8mC0pZ3yV7aT2xJ6bN9fH1qW5dS8eL4gM0kR3cP7yA2vT6zX9jB1nH5fQ8wD4sE0gK3mL7pC2yR6aV9tZ1xJ5bN8hF4qW0dS3eG7kM2cL6pY9rA1vT5zX8jB4nH0fQ3wD7sE2gK6mL9pC1yR5aV8tZ4xJ0bN3hF7q`, inviteCode: CODE, inviteCodeLocal: local ? CODE_LOCAL : null, reach: r,
});
const preview: CollabJoinPreview = {
  projectId: `sp_${'4e'.repeat(16)}`, name: 'Garden plans', inviter: { personId: PERSON as CollabJoinPreview['inviter']['personId'], deviceId: DEV as CollabJoinPreview['hostDeviceId'] }, hostDeviceId: DEV as CollabJoinPreview['hostDeviceId'],
  role: 'contributor', expiresAt: Date.now() + 14 * 60_000, code: '4821 0937 5560', routes: { addresses: 3, relay: false },
  hostAddresses: [{ address: '/ip4/203.0.113.7/tcp/41844', kind: 'public' }, { address: '/ip4/192.168.1.20/tcp/41844', kind: 'private' }, { address: '/ip6/2001:db8:4f2::20/tcp/41844', kind: 'public' }],
  alreadyHeld: null, identity: 'ready',
  what: ['Lattice Aspect connects to the host this invitation names, and joins “Garden plans” as a contributor.', 'Compare the code with the one the person who invited you reads out. If they differ, do not join.', 'The project’s shared record is kept on this PC, beside the local project you choose. Nothing in that folder is changed or run, and nothing of yours is shared.'],
};
const sharePreview = { localProjectId: 'proj_1', localName: 'Garden plans', name: 'Garden plans', memberRole: 'owner' as const, alreadyShared: null, identity: 'ready' as const, listens: false as const, what: ['This PC hosts the shared project and you are its owner.', 'Nothing from the project’s folder is shared yet.'], content: { shared: false as const, note: 'Nothing from the project’s folder is shared yet.' } };
const connection = (r: CollabReachSummary): CollabConnectionView => ({
  settings: { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null }, saved: false, grant: 'not set', grantNote: null,
  interfaces: [{ name: 'Ethernet', address: '192.168.1.20', family: 'IPv4', loopback: false, linkLocal: false, selectable: true, note: null }, { name: 'Loopback', address: '127.0.0.1', family: 'IPv4', loopback: true, linkLocal: false, selectable: true, note: 'Loopback: only this PC can reach it.' }],
  network: { mode: 'lan', reason: 'lan', reasonLabel: 'Listening', listening: 3, nearby: false } as unknown as CollabConnectionView['network'], note: 'Saving these settings opens nothing.', nearbyState: { state: 'off', note: null }, reach: r,
});

const btns = (...labels: string[]) => <><span className="grow" />{labels.map((l, i) => <button key={l} className={`btn${i === labels.length - 1 ? ' primary' : ' ghost'}`}>{l}</button>)}</>;
const dialog = (title: string, body: ReactNode, footer: ReactNode) => <Modal title={title} onClose={noop} footer={footer}>{body}</Modal>;
const join = (o: { step: 'paste' | 'preview'; text?: string; problem?: { message: string; code: string; projectId?: string } | null }) => <JoinBody step={o.step} text={o.text ?? ''} preview={o.step === 'preview' ? preview : null} choice={{ kind: 'new', name: 'Garden plans', folder: 'D:\\Projects\\Garden plans' }} projects={[{ id: 'p1', name: 'Atlas' }]} problem={o.problem ?? null} fromLink={false} joined={null} onText={noop} onChoice={noop} />;

const SHOTS: Record<string, () => ReactNode> = {
  'share-preview': () => dialog('Share a project', <ShareBody step="preview" projects={[{ id: 'proj_1', name: 'Garden plans' }]} localProjectId="proj_1" name="" preview={sharePreview} answer={null} problem={null} onPick={noop} onName={noop} />, btns('Cancel', 'Back', 'Share it')),
  'share-link-mapped': () => dialog('“Garden plans” is shared', <InviteBody form={AUTO_INVITE} connection={undefined} answer={answer(reach({}), true)} problem={null} onForm={noop} />, btns('Done: I have sent it')),
  'share-link-cgnat': () => dialog('“Garden plans” is shared', <InviteBody form={AUTO_INVITE} connection={undefined} answer={answer(reach({ state: 'unavailable', protocol: null, external: null, reason: 'shared-address', routerAddress: '100.64.0.9', firewall: 'allowed', globalIpv6: 0, pinholes: 0 }))} problem={null} onForm={noop} />, btns('Done: I have sent it')),
  'share-link-no-router': () => dialog('“Garden plans” is shared', <InviteBody form={AUTO_INVITE} connection={undefined} answer={answer(reach({ state: 'unavailable', protocol: null, external: null, reason: 'no-router', firewall: 'blocked', globalIpv6: 1, pinholes: 0 }))} problem={null} onForm={noop} />, btns('Done: I have sent it')),
  'invite-form': () => dialog('Invite someone to “Garden plans”', <InviteBody form={AUTO_INVITE} connection={connection(reach({ state: 'mapped' }))} answer={null} problem={null} onForm={noop} />, btns('Cancel', 'Make the invitation')),
  'join-paste': () => dialog('Join a shared project', join({ step: 'paste' }), btns('Cancel', 'Look at the invitation')),
  'join-preview': () => dialog('Join a shared project', join({ step: 'preview' }), btns('Cancel', 'Back', 'Join')),
  'join-typo': () => dialog('Join a shared project', join({ step: 'paste', text: CODE.replace('6X01', '6X0I'), problem: { message: 'typo', code: 'INVITATION_TYPO' } }), btns('Cancel', 'Look at the invitation')),
  'join-code': () => dialog('Join a shared project', join({ step: 'paste', text: CODE }), btns('Cancel', 'Look at the invitation')),
  'join-unknown': () => dialog('Join a shared project', join({ step: 'paste', text: CODE, problem: { message: 'unknown', code: 'INVITATION_UNKNOWN' } }), btns('Cancel', 'Look at the invitation')),
  'join-reconnect': () => dialog('Join a shared project', join({ step: 'paste', text: 'lattice-aspect://join/lsi4.IU5hY2tlZCByZWNvbm5lY3QgbGluaw', problem: { message: 'reconnect', code: 'RECONNECT_LINK', projectId: preview.projectId } }), btns('Cancel', 'Reconnect')),
  connection: () => <div className="shp-connection" style={{ maxWidth: 1100, margin: '24px auto', padding: 16 }}>
    <section className="shp-sec"><h4>How this PC may be reached</h4><ReachNote reach={reach({ state: 'mapped', firewall: 'allowed' })} />
      <SettingsForm view={connection(reach({ state: 'mapped' }))} draft={draftOf(connection(reach({})).settings)} problem={null} saved={false} busy={false} onDraft={noop} onSave={noop} /></section>
  </div>,
  // asking the router turned off: Advanced is open on its switch, and the words say only this network can join
  'connection-advanced': () => <div className="shp-connection" style={{ maxWidth: 1100, margin: '24px auto', padding: 16 }}>
    <section className="shp-sec"><h4>How this PC may be reached</h4><ReachNote reach={reach({ mapping: false, state: 'off' })} />
      <SettingsForm view={connection(reach({ mapping: false, state: 'off' }))} draft={{ ...draftOf(connection(reach({})).settings), routerMapping: false }} problem={null} saved={false} busy={false} onDraft={noop} onSave={noop} /></section>
  </div>,
};

const name = new URLSearchParams(location.search).get('shot') ?? 'share-link-mapped';
createRoot(document.getElementById('root')!).render(<div className="sw-fill" style={{ minHeight: '100vh' }}>{(SHOTS[name] ?? SHOTS['share-link-mapped']!)()}</div>);
