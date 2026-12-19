/**
 * The label for a shell step in the transcript: the command's words wrapped into lines of at most `width` columns.
 * A word longer than a line starts a new line and is cut into width-sized pieces.
 */
export function commandLabel(command, width) {
  const lines = [];
  let line = '';
  for (const word of command.trim().split(/\s+/).filter(Boolean)) {
    if (word.length > width) {
      if (line) lines.push(line);
      for (let i = 0; i < word.length; i += width) lines.push(word.slice(i, i + width));
      line = lines.pop();
    } else if (!line) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  lines.push(line);
  return lines;
}
