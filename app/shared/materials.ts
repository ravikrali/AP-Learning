// The printable PDFs that come with a one-time "Study Material" purchase. They are kept in the R2
// bucket under products/ (never served by /media), and only sent to people who bought them.
// Built with scripts/books; upload with scripts/upload-materials.mjs. The brand name is put in front on download.

export interface Material {
  course: string
  title: string
  file: string
}

export const MATERIALS: Material[] = [
  { course: 'chem', title: 'Chemistry textbook', file: 'Chemistry-Textbook.pdf' },
  { course: 'chem', title: 'Chemistry flashcards', file: 'Chemistry-Flashcards.pdf' },
  { course: 'chem', title: 'Chemistry practice exams', file: 'Chemistry-Practice-Exams.pdf' },
  { course: 'stats', title: 'Statistics textbook', file: 'Statistics-Textbook.pdf' },
  { course: 'stats', title: 'Statistics flashcards', file: 'Statistics-Flashcards.pdf' },
  { course: 'stats', title: 'Statistics practice exams', file: 'Statistics-Practice-Exams.pdf' },
]

export const materialKey = (m: Material) => `products/${m.course}/${m.file}`
