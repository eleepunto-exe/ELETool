/*
 * ELETool - importador de animaciones ibisPaint IPV
 * Lector independiente basado en notas públicas de ingeniería inversa del
 * formato IPV. No reutiliza ipv-core.js ni requiere servicios externos.
 *
 * Alcance actual:
 * - Lee el stack final del proyecto y las imágenes RPNG de sus capas.
 * - Detecta grupos de carpetas que contienen fotogramas hermanos.
 * - Compone las capas visibles de cada grupo en una sola imagen RGBA.
 * - Si no existen grupos de frames, ofrece las capas raíz con píxeles como
 *   posibles fotogramas (requiere revisión del usuario).
 * - Modos de fusión no normales se renderizan como Normal y se advierte.
 */
(function (global) {
  "use strict";

  const MAX_CANVAS_PIXELS = 25000000;
  const MAX_RECORDS = 250000;

  class IPVReader {
    constructor(bytes, start = 0, end = bytes.length) {
      this.bytes = bytes;
      this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      this.pos = start;
      this.end = end;
    }
    need(n) {
      if (!Number.isSafeInteger(n) || n < 0 || this.pos + n > this.end) {
        throw new Error("El archivo IPV está incompleto o contiene una longitud inválida.");
      }
    }
    u8() { this.need(1); return this.view.getUint8(this.pos++); }
    u16() { this.need(2); const v = this.view.getUint16(this.pos, false); this.pos += 2; return v; }
    u32() { this.need(4); const v = this.view.getUint32(this.pos, false); this.pos += 4; return v; }
    i32() { this.need(4); const v = this.view.getInt32(this.pos, false); this.pos += 4; return v; }
    f32() { this.need(4); const v = this.view.getFloat32(this.pos, false); this.pos += 4; return v; }
    f64() { this.need(8); const v = this.view.getFloat64(this.pos, false); this.pos += 8; return v; }
    take(n) { this.need(n); const v = this.bytes.subarray(this.pos, this.pos + n); this.pos += n; return v; }
    skip(n) { this.need(n); this.pos += n; }
    utf() {
      const len = this.u16();
      const data = this.take(len);
      return new TextDecoder("utf-8", { fatal: false }).decode(data);
    }
  }

  async function parseRecords(bytes, start = 0, end = bytes.length) {
    const r = new IPVReader(bytes, start, end);
    const records = [];
    while (r.pos < r.end) {
      if (r.end - r.pos < 12) throw new Error("El archivo IPV termina dentro de un registro.");
      const offset = r.pos;
      const kind = r.u8();
      r.u8(); // byte reservado
      const type = r.u8();
      const sub = r.u8();
      const length = r.u32();
      if (length > r.end - r.pos - 4) throw new Error("Un registro IPV declara más datos de los que contiene el archivo.");
      const payload = r.take(length);
      const trailer = r.i32();
      if (trailer !== -(8 + length)) {
        throw new Error("La estructura de registros IPV no coincide con el formato esperado.");
      }
      records.push({ kind, type, sub, payload, offset, length });
      if (records.length > MAX_RECORDS) throw new Error("El proyecto contiene demasiados registros para procesarlo con seguridad.");
      // Ceder el hilo periódicamente: los IPV grandes pueden contener miles
      // de registros y no deben bloquear el primer render de la PWA.
      if (records.length % 500 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    return records;
  }

  function parseCanvasInfo(record) {
    const r = new IPVReader(record.payload);
    r.f64();
    const width = r.u32();
    const height = r.u32();
    const projectId = r.utf();
    const artworkType = r.pos < r.end ? r.u8() : null;
    return { width, height, projectId, artworkType };
  }

  function parseImageRecord(record) {
    const r = new IPVReader(record.payload);
    r.f64();
    const layerId = r.i32();
    const kind = r.i32();
    const format = r.u16();
    const dataLength = r.u32();
    const data = r.take(dataLength);
    return { layerId, kind, format, data };
  }

  function parseLayerRecord(record) {
    const r = new IPVReader(record.payload);
    const id = r.i32();
    const flags = r.u8();
    const opacity = r.f32();
    const blend = r.i32();
    r.i32(); // constante
    r.u32(); // campo reservado/desconocido
    const name = r.utf();
    r.i32();
    r.i32();
    const parent = r.i32();
    r.i32();
    r.u32();
    r.i32();
    return {
      id, flags, visible: (flags & 1) !== 0,
      opacity: Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 1)),
      blend, name, parent,
      isFolder: record.sub === 3
    };
  }

  function parseFooter(record) {
    const r = new IPVReader(record.payload);
    const signature = r.u32();
    if (signature !== 0x527 && signature !== 0x57a) throw new Error("El bloque final del proyecto IPV no es compatible con las variantes conocidas.");
    const projectId = r.utf();
    const title = r.utf();
    r.skip(16);
    r.f64(); r.f64(); r.f64();
    r.u32(); r.u32(); // total seconds (u64)
    r.u16();
    const width = r.u32();
    const height = r.u32();
    r.utf();
    r.skip(8);
    r.u16(); // número de imágenes con píxeles
    const layerCount = r.u32();
    if (layerCount > 10000) throw new Error("El proyecto contiene demasiadas capas.");
    const layers = [];
    for (let i = 0; i < layerCount; i++) {
      if (r.end - r.pos < 12) throw new Error("La lista final de capas está incompleta.");
      const kind = r.u8();
      r.u8();
      const type = r.u8();
      const sub = r.u8();
      const length = r.u32();
      const payload = r.take(length);
      const trailer = r.i32();
      if (trailer !== -(8 + length)) throw new Error("Un registro de capa tiene una longitud inválida.");
      layers.push(parseLayerRecord({ kind, type, sub, payload }));
    }
    return { projectId, title, width, height, layers };
  }

  async function decodeRPNG(data, canvasWidth, canvasHeight) {
    const r = new IPVReader(data);
    const magic = String.fromCharCode(...r.take(4));
    if (magic !== "RPNG") throw new Error("Una capa utiliza un formato de imagen IPV no reconocido.");
    const headerLength = r.u32();
    r.u32(); // reservado
    if (headerLength !== 45) throw new Error("La cabecera RPNG no tiene el tamaño esperado.");
    r.u8(); // flag
    const values = [];
    for (let i = 0; i < 11; i++) values.push(r.u32());
    const [sourceCanvasW, sourceCanvasH, boxW, boxH, boxX, boxYFromBottom, pngW, pngH, pad, , indexBytes] = values;
    if (sourceCanvasW !== canvasWidth || sourceCanvasH !== canvasHeight) {
      throw new Error("Una capa tiene dimensiones distintas a las del lienzo del proyecto.");
    }
    if (!boxW || !boxH || !pngW || !pngH || boxW * boxH > canvasWidth * canvasHeight || indexBytes % 4 !== 0) {
      throw new Error("La región de píxeles de una capa es inválida.");
    }
    const entryCount = indexBytes / 4;
    if (entryCount > boxW * boxH + 1) throw new Error("El índice de píxeles RPNG es demasiado grande.");
    const runs = [];
    let runPixels = 0;
    for (let i = 0; i < entryCount; i++) {
      const gap = r.u16();
      const run = r.u16();
      runs.push({ gap, run });
      runPixels += run;
    }
    const pngLength = r.u32();
    const pngBytes = r.take(pngLength);
    if (r.pos !== r.end) throw new Error("Una capa RPNG contiene datos adicionales desconocidos.");
    if (pad > pngW * pngH || runPixels > pngW * pngH - pad) throw new Error("El índice RPNG apunta fuera de la imagen comprimida.");

    const bitmap = await createImageBitmap(new Blob([pngBytes], { type: "image/png" }));
    if (bitmap.width !== pngW || bitmap.height !== pngH) {
      bitmap.close && bitmap.close();
      throw new Error("La imagen compacta de una capa tiene dimensiones inesperadas.");
    }
    const compactCanvas = document.createElement("canvas");
    compactCanvas.width = pngW;
    compactCanvas.height = pngH;
    const compactCtx = compactCanvas.getContext("2d", { willReadFrequently: true });
    compactCtx.drawImage(bitmap, 0, 0);
    bitmap.close && bitmap.close();
    const compact = compactCtx.getImageData(0, 0, pngW, pngH).data;
    compactCanvas.width = compactCanvas.height = 1;

    const out = new Uint8ClampedArray(canvasWidth * canvasHeight * 4);
    let position = 0;
    let sourceIndex = 0;
    const boxArea = boxW * boxH;
    for (const item of runs) {
      position += item.gap;
      if (position > boxArea) throw new Error("El índice RPNG excede los límites del dibujo.");
      for (let j = 0; j < item.run; j++) {
        if (position >= boxArea || sourceIndex >= runPixels) throw new Error("El índice RPNG contiene un tramo inválido.");
        const localX = position % boxW;
        const localYFromBottom = Math.floor(position / boxW);
        const targetX = boxX + localX;
        const targetY = canvasHeight - 1 - (boxYFromBottom + localYFromBottom);
        const compactX = sourceIndex % pngW;
        const compactY = pngH - 1 - Math.floor(sourceIndex / pngW);
        if (targetX >= 0 && targetX < canvasWidth && targetY >= 0 && targetY < canvasHeight) {
          const si = (compactY * pngW + compactX) * 4;
          const di = (targetY * canvasWidth + targetX) * 4;
          out[di] = compact[si];
          out[di + 1] = compact[si + 1];
          out[di + 2] = compact[si + 2];
          out[di + 3] = compact[si + 3];
        }
        position++;
        sourceIndex++;
      }
    }
    if (sourceIndex !== runPixels) throw new Error("No se pudieron recuperar todos los píxeles de una capa.");
    return out;
  }

  function getChildrenMap(layers) {
    const map = new Map();
    for (const layer of layers) {
      if (!map.has(layer.parent)) map.set(layer.parent, []);
      map.get(layer.parent).push(layer);
    }
    return map;
  }

  function makeFrameGroups(layers, imageMap) {
    const children = getChildrenMap(layers);
    const folderMap = new Map(layers.filter(x => x.isFolder).map(x => [x.id, x]));
    const hasPixelsMemo = new Map();
    function hasPixels(folderId, seen = new Set()) {
      if (hasPixelsMemo.has(folderId)) return hasPixelsMemo.get(folderId);
      if (seen.has(folderId)) return false;
      seen.add(folderId);
      const kids = children.get(folderId) || [];
      const found = kids.some(child => imageMap.has(child.id) || (child.isFolder && hasPixels(child.id, seen)));
      hasPixelsMemo.set(folderId, found);
      return found;
    }
    function folderDepth(folder) {
      let depth = 0, parent = folder.parent, guard = 0;
      while (parent !== -5 && folderMap.has(parent) && guard++ < 100) {
        depth++;
        parent = folderMap.get(parent).parent;
      }
      return depth;
    }
    const siblingSets = new Map();
    for (const folder of folderMap.values()) {
      if (!hasPixels(folder.id)) continue;
      const key = String(folder.parent);
      if (!siblingSets.has(key)) siblingSets.set(key, []);
      siblingSets.get(key).push(folder);
    }
    const candidates = Array.from(siblingSets.values()).filter(set => set.length >= 2);
    if (candidates.length) {
      candidates.sort((a, b) => {
        if (b.length !== a.length) return b.length - a.length;
        return folderDepth(a[0]) - folderDepth(b[0]);
      });
      return { groups: candidates[0].map(folder => ({ id: folder.id, name: folder.name, node: folder, children, folderMap })), mode: "folders" };
    }
    const rootLayers = (children.get(-5) || []).filter(layer => !layer.isFolder && imageMap.has(layer.id));
    if (rootLayers.length >= 2) {
      return { groups: rootLayers.map(layer => ({ id: layer.id, name: layer.name, node: layer, children, folderMap })), mode: "layers" };
    }
    // Si hay una única carpeta contenedora con varias carpetas de fotograma,
    // el conjunto de carpetas internas ya habrá sido detectado arriba.
    return { groups: [], mode: "none" };
  }

  async function renderFrameNode(node, children, folderMap, imageMap, canvasWidth, canvasHeight, warnings, depth = 0) {
    if (depth > 30) throw new Error("La jerarquía de carpetas es demasiado profunda.");
    if (!node.visible || node.opacity <= 0) {
      const blank = document.createElement("canvas");
      blank.width = canvasWidth; blank.height = canvasHeight;
      return blank;
    }
    const canvas = document.createElement("canvas");
    canvas.width = canvasWidth; canvas.height = canvasHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("El navegador no pudo crear el lienzo para componer el frame.");

    if (node.isFolder) {
      const kids = children.get(node.id) || [];
      for (const child of kids) {
        if (!child.visible || child.opacity <= 0) continue;
        const childCanvas = await renderFrameNode(child, children, folderMap, imageMap, canvasWidth, canvasHeight, warnings, depth + 1);
        ctx.save();
        ctx.globalAlpha = child.opacity;
        if (child.blend !== 0) warnings.add("Se encontraron modos de fusión distintos de Normal; esos elementos se importaron como Normal.");
        ctx.drawImage(childCanvas, 0, 0);
        ctx.restore();
        childCanvas.width = childCanvas.height = 1;
      }
      if (node.blend !== 0) warnings.add("Una carpeta usa un modo de fusión distinto de Normal; se importó como Normal.");
    } else {
      const imageData = imageMap.get(node.id);
      if (!imageData) return canvas;
      const rgba = await decodeRPNG(imageData, canvasWidth, canvasHeight);
      const image = new ImageData(rgba, canvasWidth, canvasHeight);
      ctx.putImageData(image, 0, 0);
    }
    return canvas;
  }

  async function canvasToPNG(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("El navegador no pudo codificar un frame PNG.")), "image/png");
    });
  }

  async function readAnimationFile(file, onProgress) {
    if (!file || !/\.ipv$/i.test(file.name || "")) throw new Error("Selecciona un archivo de proyecto .ipv de ibisPaint.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const records = await parseRecords(bytes);
    const canvasRecord = records.find(x => x.kind === 1 && x.type === 1 && x.sub === 0);
    const footerRecord = records.find(x => x.kind === 1 && x.type === 6 && x.sub === 0);
    if (!canvasRecord || !footerRecord) throw new Error("No se encontró la estructura de lienzo y capas esperada en este IPV.");
    const canvasInfo = parseCanvasInfo(canvasRecord);
    const footer = parseFooter(footerRecord);
    // El encabezado conserva el tamaño inicial; el footer contiene el tamaño
    // actual después de posibles cambios de lienzo.
    const currentWidth = footer.width;
    const currentHeight = footer.height;
    if (!currentWidth || !currentHeight || currentWidth * currentHeight > MAX_CANVAS_PIXELS) {
      throw new Error("La resolución actual del proyecto es demasiado grande para importarla de forma segura en este dispositivo.");
    }
    const imageMap = new Map();
    for (const record of records) {
      if (record.kind !== 1 || record.type !== 5 || record.sub !== 0) continue;
      const item = parseImageRecord(record);
      if (item.kind === 1 && item.data.length && item.layerId !== -1) imageMap.set(item.layerId, item.data);
    }
    const analysis = makeFrameGroups(footer.layers, imageMap);
    if (!analysis.groups.length) {
      throw new Error("No se detectaron grupos de fotogramas. Este proyecto no presenta la estructura de animación que ELETool puede reconocer todavía.");
    }
    const frames = [];
    const warnings = new Set();
    for (let i = 0; i < analysis.groups.length; i++) {
      if (onProgress) onProgress(i, analysis.groups.length);
      const group = analysis.groups[i];
      const rawCanvas = await renderFrameNode(group.node, group.children, group.folderMap, imageMap, currentWidth, currentHeight, warnings);
      // La opacidad de la carpeta/capa superior se aplica aquí; en nodos
      // internos la aplica el padre durante la composición.
      const canvas = document.createElement("canvas");
      canvas.width = currentWidth;
      canvas.height = currentHeight;
      const finalCtx = canvas.getContext("2d");
      finalCtx.globalAlpha = group.node.opacity;
      finalCtx.drawImage(rawCanvas, 0, 0);
      rawCanvas.width = rawCanvas.height = 1;
      const blob = await canvasToPNG(canvas);
      canvas.width = canvas.height = 1;
      frames.push({
        index: i,
        name: group.name || "",
        width: currentWidth,
        height: currentHeight,
        blob,
        objectURL: URL.createObjectURL(blob),
        selected: true,
        assigned: false
      });
      if (onProgress) onProgress(i + 1, analysis.groups.length);
      // Ceder el hilo entre fotogramas para no congelar navegadores móviles.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return {
      title: footer.title || file.name,
      width: currentWidth,
      height: currentHeight,
      artworkType: canvasInfo.artworkType,
      mode: analysis.mode,
      frames,
      warnings: Array.from(warnings),
      recordCount: records.length
    };
  }

  global.ELEToolIPV = { readAnimationFile };
})(window);
