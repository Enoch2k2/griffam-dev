import Link from "next/link";

export const metadata = {
  title: "Learn",
  description: "Read Enoch Griffith’s engineering blog and explore upcoming coding videos and mentoring.",
};

export default function Page() {
  return (
    <section className="page-section">
      <p className="eyebrow">Learn</p>
      <h1>Engineering notes.</h1>
      <p className="lead">
        I write about building web applications, from the first interface to
        the database and services behind it.
      </p>
      <Link className="button" href="/learn/blog">Read the blog →</Link>
      <section className="content-section" aria-labelledby="upcoming">
        <p className="eyebrow">Coming later</p>
        <h2 id="upcoming">Coding videos and mentoring</h2>
        <p className="body-copy">
          I’m planning video walkthroughs for independent study and one-to-one
          sessions for developers who want feedback on their code.
        </p>
        <div className="actions">
          <Link className="text-link" href="/learn/videos">Video plans →</Link>
          <Link className="text-link" href="/mentoring">Mentoring plans →</Link>
        </div>
      </section>
    </section>
  );
}
