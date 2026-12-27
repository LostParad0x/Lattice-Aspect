import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Z_IMAGE_TURBO as Z } from '@shared/local-media-recipe-zimage';
import { recipeBytes, shownValues, type StudioValues } from '@shared/local-media-recipes';
import type { RecipeView, StudioItem, StudioReport } from '@shared/local-media-studio';
import { SHARE_NONE, SHARE_NONE_OFF, SHARE_NO_REMOVAL, autoShareLine, type ShareRecordView, type StudioShareReport } from '@shared/local-media-share';
import { CreativeStudioView, type CreativeStudioViewProps } from '../CreativeStudio';

/**
 * Sharing what you make in Creative Studio (2026-11-23; StudioShare.tsx): Share to a project… with no project (one sentence,
 * no button), with projects (Share, or why not), "Shared to <project>" with the sentence that it stays there, the gallery's
 * mark, and the per-project choice beside Create (off by default; its line when on). Drawn from fixtures; nothing is fetched.
 */

const { graph: _graph, ...recipe } = Z;
const T0 = Date.parse('2026-11-23T14:00:00.000Z');
const VALUES: StudioValues = { prompt: 'A red fox sitting in fresh snow by a pine.', shape: 'square', size: 'standard', seed: 7 };
const view: RecipeView = { recipe, readiness: 'ready', files: Z.files.map((f) => ({ ...f, found: f.name })), missing: [], bytes: recipeBytes(Z) };
const item: StudioItem = { id: 'a1b2c3d4', state: 'done', recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: VALUES.prompt as string, values: VALUES, shown: shownValues(Z, VALUES), requestedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 6000).toISOString(), seconds: 6, profileName: 'ComfyUI', files: [{ kind: 'image', filename: 'Z_Image_Turbo_00001_.png', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_Image_Turbo_00001_.png', url: '/api/local-media/studio/results/a1b2c3d4/file?i=0' }] };
const report: StudioReport = { recipes: [view], comfy: { state: 'running', profile: 'ComfyUI', port: 8188 }, current: item, results: [item], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 } };
const SP = `sp_${'a'.repeat(32)}`;
const share = (more: Partial<StudioShareReport> = {}): StudioShareReport => ({ collab: true, projects: [{ projectId: SP, name: 'Garden plans', canShare: true }, { projectId: `sp_${'b'.repeat(32)}`, name: 'Harbour models', canShare: false, why: 'Your role there (Viewer) does not add files.' }], auto: null, shares: [], removal: SHARE_NO_REMOVAL, ...more });
const record: ShareRecordView = { runId: item.id, file: 0, projectId: SP, projectName: 'Garden plans', artifactId: 'x', versionId: 'x', path: 'Creative Studio/Z_Image_Turbo_00001_.png', messageId: 'm', by: { kind: 'owner' }, auto: false, at: new Date(T0).toISOString(), durability: 'accepted' };
const draw = (props: Partial<CreativeStudioViewProps> = {}) => renderToStaticMarkup(createElement(CreativeStudioView, { now: T0 + 10_000, report, initial: { kind: 'image', recipe: Z.id, values: VALUES }, ...props }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/\s+/g, ' ');

describe('Share to a project…', () => {
  it('is among a result\'s actions; with no project it says so in one sentence, with no button', () => {
    expect(text(draw({ share: share() }))).toContain('Share to a project…');
    for (const none of [SHARE_NONE, SHARE_NONE_OFF]) {
      const html = draw({ share: share({ projects: [], none, collab: none === SHARE_NONE }), initialShareOpen: true });
      expect(text(html)).toContain(none);
      expect(html).not.toContain('>Share<');
    }
  });

  it('lists the projects: Share where it can, why not where it cannot, and what goes and what does not', () => {
    const t = text(draw({ share: share(), initialShareOpen: true }));
    expect(t).toContain('Garden plans Share');
    expect(t).toContain('Harbour models Your role there (Viewer) does not add files.');
    expect(t).toContain('Members see only that, never this PC.');
  });

  it('once shared: "Shared to <project>", that it stays there, Shared in the list, and the gallery\'s mark', () => {
    const html = draw({ share: share({ shares: [record] }), initialShareOpen: true });
    const t = text(html);
    expect(t).toContain('Shared to Garden plans');
    expect(t).toContain(SHARE_NO_REMOVAL);
    expect(t).toContain('Garden plans Shared');
    expect(html).toContain('<span class="cs-tile-shared">Shared</span>');
    // the room message not posted is said
    expect(text(draw({ share: share({ shares: [{ ...record, messageId: null, messageProblem: 'The project\'s host did not accept the message (not-allowed).' }] }) }))).toContain('its room message was not posted: The project\'s host did not accept the message (not-allowed).');
  });
});

describe('the per-project choice beside Create', () => {
  it('off by default, offering only projects it can share to; on, it says so; with no project it is not drawn', () => {
    const off = draw({ share: share() });
    expect(off).toContain('aria-label="While I work in this project, share what I create to it"');
    expect(off).toContain('<option value="" selected="">no project (off)</option>');
    expect(off).toContain(`<option value="${SP}">Garden plans</option>`);
    expect(off).not.toContain('Harbour models</option>');
    expect(text(off)).not.toContain(autoShareLine('Garden plans'));
    const on = draw({ share: share({ auto: { projectId: SP, name: 'Garden plans', since: new Date(T0).toISOString() } }) });
    expect(on).toContain(`<option value="${SP}" selected="">Garden plans</option>`);
    expect(text(on)).toContain(autoShareLine('Garden plans'));
    expect(draw({ share: share({ projects: [], none: SHARE_NONE }) })).not.toContain('share what I create');
    expect(draw()).not.toContain('share what I create');
  });
});
