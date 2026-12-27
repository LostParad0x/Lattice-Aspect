import { useEffect, useId, useState, type CSSProperties } from 'react';
import { ATTACHMENT_LIMITS } from '@shared/attachments';
import { DEFAULT_PICTURE_STRENGTH, type StudioPictureSource } from '@shared/local-media-studio';

export type PictureDraft = { strength: number } & ({ file: File } | { source: StudioPictureSource; url: string });

export function encodePicture(file: File): Promise<StudioPictureSource> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ bytes: String(reader.result).split(',')[1] ?? '' });
    reader.onerror = () => reject(new Error('The picture could not be read. Pick it again.'));
    reader.readAsDataURL(file);
  });
}

export function StudioPicture({ draft, onChange }: { draft?: PictureDraft; onChange: (v?: PictureDraft) => void }) {
  const strengthHintId = useId();
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState<string>();
  const file = draft && 'file' in draft ? draft.file : undefined;
  useEffect(() => {
    if (!file) { setPreview(undefined); return; }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const choose = (picked?: File) => {
    if (!picked) return;
    if (picked.size > ATTACHMENT_LIMITS.nativeImageBytes) { setError('Choose a PNG, JPEG or WebP of at most 5 MB.'); return; }
    setError(undefined);
    onChange({ file: picked, strength: DEFAULT_PICTURE_STRENGTH });
  };
  return <fieldset className="cs-picture" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); choose(e.dataTransfer.files[0]); }}>
    <legend>Starting picture</legend>
    {draft ? <>
      <img src={'url' in draft ? draft.url : preview} alt="Starting picture preview" />
      <button type="button" className="btn sm ghost" onClick={() => { onChange(); setError(undefined); }}>Remove picture</button>
      <label className="cs-range" style={{ '--cs-fill': Math.round(draft.strength * 100) + '%' } as CSSProperties}>How much to change · {Math.round(draft.strength * 100)}%
        <input type="range" aria-describedby={strengthHintId} min="1" max="100" value={Math.round(draft.strength * 100)} onChange={e => onChange({ ...draft, strength: Number(e.target.value) / 100 })} />
      </label>
      <small id={strengthHintId}>Around 30% gives nearly the same picture. Around 60% keeps the layout and redraws the details.</small>
    </> : <label>Drop or choose a picture
      <input type="file" accept="image/png,image/jpeg,image/webp" onChange={e => { choose(e.target.files?.[0]); e.target.value = ''; }} />
    </label>}
    {error ? <span role="alert" className="cs-refused">{error}</span> : null}
  </fieldset>;
}
