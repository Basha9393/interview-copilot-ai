import * as pdfjsLib from 'pdfjs-dist';
import mammoth from 'mammoth';

// Initialize PDF.js worker
const pdfjs = (pdfjsLib as any).default || pdfjsLib;

if (pdfjs?.GlobalWorkerOptions) {
  // Use UNPKG which is generally more reliable for worker scripts in browser environments
  pdfjs.GlobalWorkerOptions.workerSrc = 'https://unpkg.com/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
} else {
  console.warn("PDF.js GlobalWorkerOptions could not be resolved.");
}

export async function extractTextFromFile(file: File): Promise<string> {
  const fileType = file.type;
  const fileName = file.name.toLowerCase();

  if (fileType === 'application/pdf' || fileName.endsWith('.pdf')) {
    return extractTextFromPDF(file);
  } else if (
    fileType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || 
    fileName.endsWith('.docx')
  ) {
    return extractTextFromDOCX(file);
  } else if (fileType === 'text/plain' || fileName.endsWith('.txt')) {
    return await file.text();
  } else {
    throw new Error('Unsupported file type. Please upload PDF, DOCX, or TXT.');
  }
}

async function extractTextFromPDF(file: File): Promise<string> {
  if (!pdfjs) throw new Error("PDF.js library not loaded");

  const arrayBuffer = await file.arrayBuffer();
  // Use the resolved pdfjs instance
  const loadingTask = pdfjs.getDocument({ data: arrayBuffer });
  const pdf = await loadingTask.promise;
  
  let fullText = '';
  
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    const pageText = textContent.items
      .map((item: any) => item.str)
      .join(' ');
    fullText += pageText + '\n\n';
  }
  
  return fullText.trim();
}

async function extractTextFromDOCX(file: File): Promise<string> {
  const arrayBuffer = await file.arrayBuffer();
  
  // Robustly resolve mammoth library instance
  const mammothLib = (mammoth as any).extractRawText ? mammoth : (mammoth as any).default || mammoth;
  
  if (!mammothLib?.extractRawText) {
    throw new Error("Mammoth library (DOCX parser) not loaded correctly.");
  }

  const result = await mammothLib.extractRawText({ arrayBuffer });
  return result.value.trim();
}
