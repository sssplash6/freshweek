import Link from "next/link";

export default function NotFound() {
  return (
    <main className="flex flex-1 items-center justify-center px-6 py-10">
      <div className="w-full max-w-sm p-2 text-center">
        <div className="text-base text-muted-fg">
          freshman.academy
        </div>
        <h1 className="page-title">Page not found</h1>
        <p className="mt-2 text-sm text-muted-fg">
          That page doesn&rsquo;t exist — probably an old link.
        </p>
        <Link
          href="/dashboard"
          className="mt-5 inline-block rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark"
        >
          Back to dashboard
        </Link>
      </div>
    </main>
  );
}
