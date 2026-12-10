import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const MAX_FILE_SIZE = 15 * 1024 * 1024;
const MAX_PDF_PAGES = 5;

export interface ReceiptSuggestion {
  name: string;
  amount?: number;
  dueDate?: string;
}

export async function readReceiptText(file: File): Promise<string> {
  if (file.size > MAX_FILE_SIZE) {
    throw new Error("Choose a receipt smaller than 15 MB.");
  }

  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const isImage = file.type.startsWith("image/");
  if (!isPdf && !isImage) {
    throw new Error("Choose a PDF or image file.");
  }

  if (isPdf) {
    const { getDocument, GlobalWorkerOptions } = await import("pdfjs-dist");
    GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    const loadingTask = getDocument({ data: await file.arrayBuffer() });
    try {
      const pdf = await loadingTask.promise;
      if (pdf.numPages > MAX_PDF_PAGES) {
        throw new Error(`This PDF has more than ${MAX_PDF_PAGES} pages. Upload a shorter receipt.`);
      }
      const pagesToRead = pdf.numPages;
      const pageText: string[] = [];

      for (let pageNumber = 1; pageNumber <= pagesToRead; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        pageText.push(content.items
          .map(item => "str" in item ? item.str : "")
          .filter(Boolean)
          .join(" "));
      }

      const text = pageText.join("\n").trim();
      if (text.length >= 20) return text;

      const worker = await createOcrWorker();
      try {
        const scannedText: string[] = [];
        for (let pageNumber = 1; pageNumber <= pagesToRead; pageNumber += 1) {
          const page = await pdf.getPage(pageNumber);
          const initialViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(2, 1800 / initialViewport.width);
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Your browser could not prepare the PDF for scanning.");
          await page.render({ canvas, canvasContext: context, viewport }).promise;
          scannedText.push((await worker.recognize(canvas)).data.text);
          canvas.width = 0;
          canvas.height = 0;
        }
        return scannedText.join("\n").trim();
      } finally {
        await worker.terminate();
      }
    } finally {
      await loadingTask.destroy();
    }
  }

  const imageUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = imageUrl;
    await image.decode();
    const worker = await createOcrWorker();
    try {
      return (await worker.recognize(image)).data.text.trim();
    } finally {
      await worker.terminate();
    }
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

async function createOcrWorker() {
  const { createWorker } = await import("tesseract.js");
  return createWorker("eng");
}

function parseDate(value: string): string | undefined {
  const iso = value.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const local = value.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/);
  if (local) return validDate(Number(local[3]), Number(local[2]), Number(local[1]));

  const textual = new Date(value);
  if (!Number.isNaN(textual.getTime())) {
    return validDate(textual.getFullYear(), textual.getMonth() + 1, textual.getDate());
  }
}

function validDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function findAmount(lines: string[]): number | undefined {
  const amountLabels = /\b(?:total\s+amount\s+due|amount\s+due|balance\s+due|total\s+due|amount\s+payable|total\s+payable|grand\s+total|total)\b/i;
  const money = /(?:A\$|AUD\s*|\$)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?/i;

  for (const line of lines) {
    const label = amountLabels.exec(line);
    if (!label) continue;
    const match = money.exec(line.slice(label.index + label[0].length));
    if (!match) continue;
    const amount = Number(`${match[1].replace(/,/g, "")}.${match[2] ?? "00"}`);
    if (Number.isFinite(amount)) return amount;
  }
}

export function suggestReceiptFields(text: string, fileName: string): ReceiptSuggestion {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const name = lines.find(line =>
    /[a-z]/i.test(line) &&
    !/^(?:receipt|invoice|tax invoice|bill|statement|abn)\b/i.test(line) &&
    line.length <= 60,
  );
  const dueLine = lines.find(line => /\b(?:due date|payment due|pay by|due on)\b/i.test(line));
  const dueDateValue = dueLine?.replace(/\b(?:due date|payment due|pay by|due on)\b/i, "");
  const dueDate = dueDateValue ? parseDate(dueDateValue) : undefined;

  return {
    name: name ?? (fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim() || "Uploaded bill"),
    amount: findAmount(lines),
    dueDate,
  };
}
