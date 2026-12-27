import { RELEASE_VERSION } from '@shared/release-version';
import { PAGE_STAMP } from '../buildStamp';
import { useHealth } from '../ideQueries';
import { SetGroup, SetLabel, SetNote, SetRow } from './rows';
import betaNotice from './beta-notice.txt?raw';

declare const __LATTICE_VERSION__: string | undefined;
const pageVersion = typeof __LATTICE_VERSION__ === 'string' ? __LATTICE_VERSION__ : '';

/** The public repository. Every release has a tag `v<version>` on the exact source its Setup was built from. */
const repository = 'https://github.com/LostParad0x/Lattice-Aspect';
const sourceNotice = `Lattice Aspect
Copyright (C) 2026 The Lattice Aspect Authors

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, version 3 of the License, with the additional permission
stated in the LICENSE file.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
details.`;
const permission = `Additional permission under GNU AGPL version 3 section 7

If you modify this Program, or any covered work, by linking or combining it with the Claude Agent SDK (the package
@anthropic-ai/claude-agent-sdk, or a later version of that library made available by its publisher), the licensors
of this Program grant you additional permission to convey the resulting work. The Claude Agent SDK is not part of
this Program and stays under its publisher's own terms, which this permission does not change. Corresponding Source
for a non-source form of such a combination must include the source code of this Program, and need not include the
source code of the Claude Agent SDK.`;
const marks = `Lattice Aspect™ and the Lattice Aspect emblem are trademarks of the Lattice Aspect Authors. The licence above covers the
software, every copy of it. It does not grant any right to use the Lattice Aspect name or emblem, except to say truthfully
that your work is based on Lattice Aspect.`;

function Notice({ text }: { text: string }) {
  const [title, ...paragraphs] = text.trim().replace(/\r/g, '').split('\n\n');
  return (
    <SetGroup>
      <SetRow name={title!.split('\n')[0]} hint={title!.split('\n')[1]} />
      {paragraphs.map((paragraph) => <SetNote key={paragraph}>{paragraph}</SetNote>)}
    </SetGroup>
  );
}

export function InstalledAboutPage() {
  const { data } = useHealth();
  const build = data?.build;
  const stale = !!(PAGE_STAMP && build?.stamp && PAGE_STAMP !== build.stamp);
  return <AboutPage buildId={build?.known ? build.buildId : undefined} stale={stale} />;
}

export function AboutPage({ version = pageVersion, buildId, stale }: { version?: string; buildId?: string; stale?: boolean }) {
  const identity = buildId && /^[a-f0-9]{64}$/.test(buildId)
    ? (stale ? 'Service build ' : 'Build ') + buildId.slice(0, 12) + (stale ? ' · Reload to update this page' : '')
    : undefined;
  const valid = RELEASE_VERSION.test(version);
  const beta = valid && /^1\.0\.0-beta\./.test(version);
  return (
    <>
      <SetLabel setting="about-source">Source</SetLabel>
      <SetGroup>
        <SetRow name={valid ? 'Lattice Aspect ' + version : 'Lattice Aspect'} hint={identity} />
        <SetNote>{valid ? <a href={repository + '/tree/v' + version} target="_blank" rel="noreferrer">Source code for {version}</a>
          : <a href={repository} target="_blank" rel="noreferrer">Source code</a>}</SetNote>
        <SetNote><a href={repository + '/issues'} target="_blank" rel="noreferrer">Report a problem or suggest an idea</a></SetNote>
      </SetGroup>
      <SetLabel setting="about-licence">Licence and notices</SetLabel>
      {beta && <Notice text={betaNotice} />}
      <SetLabel>Licence</SetLabel>
      <Notice text={sourceNotice} />
      <Notice text={permission} />
      <SetNote>{marks}</SetNote>
    </>
  );
}
