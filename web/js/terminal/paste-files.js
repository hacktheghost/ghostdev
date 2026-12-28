// Which clipboard or drop contents are ours (files), and which stay the terminal's (text).
export const isImage = (file) => /^image\/(png|jpeg|gif|webp)$/.test(file.type);

export const filesOf = (data) => (data.files?.length ? [...data.files]
  : [...(data.items || [])].filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter(Boolean));

// null: leave the paste to the terminal, which treats it as it always has. Text wins (a
// spreadsheet also offers a picture of its cells), except when it only names the image files:
// copying a file in a file manager puts its name or path there as well.
export function filesToTake(files, text) {
  if (!files.length) return null;
  if (!text?.trim()) return files;
  if (!files.some(isImage)) return null;
  const lines = text.trim().split(/\r\n?|\n/);
  const named = lines.length === files.length
    && lines.every((line) => files.some((f) => f.name && (line === f.name || line.endsWith('/' + f.name) || line.endsWith('\\' + f.name))));
  return named ? files : null;
}
