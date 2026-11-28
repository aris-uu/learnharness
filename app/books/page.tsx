import { BookLibrary } from "@/components/book-library";
import { listBooks } from "@/src/server";

export const dynamic = "force-dynamic";

/** The book library (docs/book-courses-plan.md §7): installed packs and their review against the PDF. */
export default async function BooksPage({ searchParams }: { searchParams: Promise<{ book?: string }> }) {
	const { book } = await searchParams;
	return (
		<div className="h-full overflow-y-auto">
			<BookLibrary books={listBooks()} {...(book ? { initial: book } : {})} />
		</div>
	);
}
