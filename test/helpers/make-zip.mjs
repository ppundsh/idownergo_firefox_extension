// Builds ZIP files in the layout AMO produces, and damaged variants of it.
import { crc32, deflateRawSync } from "node:zlib";

const DESCRIPTOR_FLAG = 0x0008;

// Each entry: { name, data, method, flags, packed, gap, local, central, descriptor }.
// `gap` is put in front of the file. `local`, `central` and `descriptor` override single header
// fields: name, flags, method, crc, packedSize, size, offset, extra; `central` also nameLength.
// `end` overrides fields of the end record: entries, directorySize, directoryOffset, comment,
// commentLength.
export function makeZip(entries, { end = {}, beforeDirectory = Buffer.alloc(0), directoryTail = Buffer.alloc(0) } = {}) {
    const files = [];
    const directory = [];
    let offset = 0;
    for (const entry of entries) {
        if (entry.gap) {
            files.push(entry.gap);
            offset += entry.gap.length;
        }
        const data = Buffer.from(entry.data ?? "");
        const method = entry.method ?? 8;
        const packed = entry.packed ?? (method === 8 ? deflateRawSync(data) : data);
        const base = {
            name: entry.name,
            flags: entry.flags ?? DESCRIPTOR_FLAG,
            method,
            crc: crc32(data),
            packedSize: packed.length,
            size: data.length,
            offset,
            extra: Buffer.alloc(0)
        };
        const streamed = (base.flags & DESCRIPTOR_FLAG) !== 0;
        const zero = streamed ? { crc: 0, packedSize: 0, size: 0 } : {};
        const local = localHeader({ ...base, ...zero, ...entry.local });
        const parts = [local, packed];
        if (streamed) parts.push(descriptor({ ...base, ...entry.descriptor }));
        const file = Buffer.concat(parts);
        files.push(file);
        directory.push(centralHeader({ ...base, ...entry.central }));
        offset += file.length;
    }
    const central = Buffer.concat([...directory, directoryTail]);
    const comment = Buffer.from(end.comment ?? "");
    const record = Buffer.alloc(22);
    record.writeUInt32LE(0x06054b50, 0);
    record.writeUInt16LE(end.entries ?? entries.length, 8);
    record.writeUInt16LE(end.entries ?? entries.length, 10);
    record.writeUInt32LE(end.directorySize ?? central.length, 12);
    record.writeUInt32LE(end.directoryOffset ?? offset + beforeDirectory.length, 16);
    record.writeUInt16LE(end.commentLength ?? comment.length, 20);
    return Buffer.concat([...files, beforeDirectory, central, record, comment]);
}

function localHeader({ name, flags, method, crc, packedSize, size, extra }) {
    const nameBytes = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packedSize, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(extra.length, 28);
    return Buffer.concat([header, nameBytes, extra]);
}

function descriptor({ crc, packedSize, size }) {
    const bytes = Buffer.alloc(16);
    bytes.writeUInt32LE(0x08074b50, 0);
    bytes.writeUInt32LE(crc, 4);
    bytes.writeUInt32LE(packedSize, 8);
    bytes.writeUInt32LE(size, 12);
    return bytes;
}

function centralHeader({ name, nameLength, flags, method, crc, packedSize, size, offset, extra }) {
    const nameBytes = Buffer.from(name);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(packedSize, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(nameLength ?? nameBytes.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt32LE(offset, 42);
    return Buffer.concat([header, nameBytes, extra]);
}
