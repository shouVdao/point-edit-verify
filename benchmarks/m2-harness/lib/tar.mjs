/**
 * Tiny deterministic ustar writer used for `snapshots/S0.tar`. Only regular
 * files are stored; paths are project-relative POSIX paths. Long names are
 * split into the ustar `prefix` + `name` fields. No external dependencies.
 */
function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text.slice(0, length - 1), offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function splitName(name) {
  if (Buffer.byteLength(name, "utf8") <= 100) {
    return { name, prefix: "" };
  }
  const slash = name.lastIndexOf("/");
  const prefix = slash > 0 ? name.slice(0, slash) : "";
  const rest = slash > 0 ? name.slice(slash + 1) : name;
  if (Buffer.byteLength(rest, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155) {
    throw new Error(`tar path too long for ustar: ${name}`);
  }
  return { name: rest, prefix };
}

function header(entry) {
  const block = Buffer.alloc(512, 0);
  const { name, prefix } = splitName(entry.path);
  block.write(name, 0, 100, "utf8");
  writeOctal(block, 100, 8, entry.mode ?? 0o644);
  writeOctal(block, 108, 8, 0); // uid
  writeOctal(block, 116, 8, 0); // gid
  writeOctal(block, 124, 12, entry.data.length);
  writeOctal(block, 136, 12, Math.floor((entry.mtimeMs ?? 0) / 1000));
  block.fill(0x20, 148, 156); // checksum placeholder = spaces
  block.write("0", 156, 1, "ascii"); // regular file
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  block.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of block) {
    checksum += byte;
  }
  writeOctal(block, 148, 7, checksum);
  block[155] = 0x20;
  return block;
}

export function createTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    chunks.push(header({ ...entry, data }));
    chunks.push(data);
    const remainder = data.length % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}
