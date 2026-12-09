import { Slot } from "@camera-path/slots";

export default function LibraryPage() {
  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 px-5 py-12">
      <h1 className="text-xl font-semibold">Library</h1>
      <Slot name="library.content" />
    </main>
  );
}
