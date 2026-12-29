// Pure-TypeScript QCOW2 v3 overlay generator (zero qemu-img dependency!).
// Creates a ~256 KiB sparse QCOW2 v3 image backed by any read-only qcow2 or raw base image in <1 ms.
// Cloud Hypervisor v55+ opens this natively with:
//   --disk path=/vm/disk.qcow2,image_type=qcow2,backing_files=on

const QCOW_MAGIC = 0x514649fb; // "QFI\xfb"
const CLUSTER_BITS = 16; // 64 KiB clusters
const CLUSTER_SIZE = 1 << CLUSTER_BITS; // 65536
const REFCOUNT_ORDER = 4; // 16-bit refcounts (standard)
const HEADER_LEN = 104; // QCOW2 v3 standard header size (bytes)
const EXT_BACKING_FORMAT = 0xe2792aca;

export type DiskFormat = "qcow2" | "raw";

/** Detect whether an existing disk file is qcow2 or raw, and return its virtual size in bytes. */
export async function inspectDisk(path: string): Promise<{ format: DiskFormat; virtualSize: number }> {
  const st = await Deno.stat(path);
  const f = await Deno.open(path, { read: true });
  try {
    const hdr = new Uint8Array(32);
    const n = await f.read(hdr);
    if (n !== null && n >= 32) {
      const v = new DataView(hdr.buffer);
      if (v.getUint32(0, false) === QCOW_MAGIC) {
        const vsize = Number(v.getBigUint64(24, false));
        return { format: "qcow2", virtualSize: vsize };
      }
    }
    return { format: "raw", virtualSize: st.size };
  } finally {
    f.close();
  }
}

/**
 * Write a valid, empty QCOW2 v3 CoW overlay at `destPath` backed by `backingPathInVm`
 * (the path as Cloud Hypervisor sees it inside its bwrap container, e.g. `/base/debian-13.qcow2`).
 *
 * Layout (4 clusters = 256 KiB):
 *   Cluster 0 (0x00000): QCOW2 v3 header + backing format ext + backing filename string
 *   Cluster 1 (0x10000): Refcount table (entry 0 -> Cluster 2)
 *   Cluster 2 (0x20000): Refcount block (clusters 0..3 each have refcount = 1)
 *   Cluster 3 (0x30000): L1 table (all zeros -> every guest read falls through to backing file!)
 */
export async function createQcow2Overlay(opts: {
  destPath: string;
  backingPath: string;
  backingFormat: DiskFormat;
  virtualSize: number;
}): Promise<void> {
  const enc = new TextEncoder();
  const backingBytes = enc.encode(opts.backingPath);
  const fmtBytes = enc.encode(opts.backingFormat);
  if (backingBytes.length === 0 || backingBytes.length > 4096) {
    throw new Error(`qcow2 backing path length out of range: ${backingBytes.length}`);
  }

  // Round virtualSize up to cluster boundary
  const virtualSize = Math.ceil(opts.virtualSize / CLUSTER_SIZE) * CLUSTER_SIZE;
  // Each L2 cluster (64 KiB) holds 65536 / 8 = 8192 entries, covering 8192 * 64 KiB = 512 MiB
  const l2Coverage = (CLUSTER_SIZE / 8) * CLUSTER_SIZE;
  const l1Entries = Math.max(1, Math.ceil(virtualSize / l2Coverage));
  const l1Clusters = Math.max(1, Math.ceil((l1Entries * 8) / CLUSTER_SIZE));
  const totalMetaClusters = 3 + l1Clusters; // C0 header, C1 refcount table, C2 refcount block, C3.. L1 table
  if (totalMetaClusters > CLUSTER_SIZE / 2) {
    throw new Error(`virtualSize too large for single refcount block: ${virtualSize}`);
  }

  const img = new Uint8Array(totalMetaClusters * CLUSTER_SIZE);
  const dv = new DataView(img.buffer);

  // Build header extensions immediately after HEADER_LEN (offset 104):
  //   [4B type][4B len][data padded to 8B] ... [4B 0][4B 0]
  let extOff = HEADER_LEN;
  dv.setUint32(extOff, EXT_BACKING_FORMAT, false);
  dv.setUint32(extOff + 4, fmtBytes.length, false);
  img.set(fmtBytes, extOff + 8);
  extOff += 8 + Math.ceil(fmtBytes.length / 8) * 8;
  // End-of-extensions marker (8 zero bytes already zeroed)
  extOff += 8;

  const backingOff = extOff;
  img.set(backingBytes, backingOff);
  if (backingOff + backingBytes.length > CLUSTER_SIZE) {
    throw new Error("qcow2 header overflow");
  }

  // QCOW2 v3 header (big-endian)
  dv.setUint32(0, QCOW_MAGIC, false);                    // magic
  dv.setUint32(4, 3, false);                             // version = 3
  dv.setBigUint64(8, BigInt(backingOff), false);         // backing_file_offset
  dv.setUint32(16, backingBytes.length, false);          // backing_file_size
  dv.setUint32(20, CLUSTER_BITS, false);                 // cluster_bits = 16 (64 KiB)
  dv.setBigUint64(24, BigInt(virtualSize), false);       // size (virtual disk bytes)
  dv.setUint32(32, 0, false);                            // crypt_method = none
  dv.setUint32(36, l1Entries, false);                    // l1_size (entries)
  dv.setBigUint64(40, BigInt(3 * CLUSTER_SIZE), false);  // l1_table_offset = Cluster 3
  dv.setBigUint64(48, BigInt(1 * CLUSTER_SIZE), false);  // refcount_table_offset = Cluster 1
  dv.setUint32(56, 1, false);                            // refcount_table_clusters = 1
  dv.setUint32(60, 0, false);                            // nb_snapshots = 0
  dv.setBigUint64(64, 0n, false);                        // snapshots_offset = 0
  dv.setBigUint64(72, 0n, false);                        // incompatible_features = 0
  dv.setBigUint64(80, 0n, false);                        // compatible_features = 0
  dv.setBigUint64(88, 0n, false);                        // autoclear_features = 0
  dv.setUint32(96, REFCOUNT_ORDER, false);               // refcount_order = 4 (16-bit)
  dv.setUint32(100, HEADER_LEN, false);                  // header_length = 104

  // Cluster 1: Refcount table entry 0 -> Cluster 2 (0x20000)
  dv.setBigUint64(1 * CLUSTER_SIZE, BigInt(2 * CLUSTER_SIZE), false);

  // Cluster 2: Refcount block (16-bit big-endian refcount = 1 for metadata clusters 0..totalMetaClusters-1)
  for (let c = 0; c < totalMetaClusters; c++) {
    dv.setUint16(2 * CLUSTER_SIZE + c * 2, 1, false);
  }

  // Cluster 3..: L1 table left all-zero (all guest reads fall through to backing file)
  const tmp = `${opts.destPath}.${crypto.randomUUID()}.new`;
  const file = await Deno.open(tmp, { createNew: true, write: true, mode: 0o600 });
  try {
    try {
      for (let at = 0; at < img.length;) at += await file.write(img.subarray(at));
      await file.sync();
    } finally {
      file.close();
    }
    await Deno.rename(tmp, opts.destPath);
  } catch (e) {
    await Deno.remove(tmp).catch(() => {});
    throw e;
  }
}
