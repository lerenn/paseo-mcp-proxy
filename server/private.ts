import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export class PrivateFileError extends Error {}
const posix = process.platform !== "win32";

// Reads a file holding credentials: never through a symlink, and only a regular file of the daemon user that
// nobody else can read or change. The checks and the read use the same open file. Undefined when it is missing.
export function readPrivate(file: string, limit = 1024 * 1024) {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP" || code === "EMLINK") throw new PrivateFileError(file + " is a symlink. Use a regular file.");
    throw new PrivateFileError("Cannot open " + file + ".");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new PrivateFileError(file + " is not a regular file.");
    if (posix && stat.uid !== process.getuid?.())
      throw new PrivateFileError(file + " belongs to another user. It must belong to the user running Paseo.");
    if (posix && stat.mode & 0o077) throw new PrivateFileError(file + " is open to other users. Run chmod 600 on it.");
    if (stat.size > limit) throw new PrivateFileError(file + " is too large.");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// Creates a credential file readable only by the daemon user. Fails if anything already exists at the path.
export function createPrivate(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
