import { HeroVideo } from "../landing/interactive";

/** A YouTube video in docs: shows the poster and loads the player only on click. */
export function DemoVideo({ id, title, label, poster }: { id: string; title: string; label: string; poster: string }) {
  return (
    <div className="not-prose relative my-6 aspect-video w-full overflow-hidden rounded-xl border border-fd-border bg-fd-card">
      <HeroVideo videoId={id} title={title} label={label}>
        {/* eslint-disable-next-line @next/next/no-img-element -- static export, poster only */}
        <img src={poster} alt="" loading="lazy" className="absolute inset-0 size-full object-cover" />
      </HeroVideo>
    </div>
  );
}
