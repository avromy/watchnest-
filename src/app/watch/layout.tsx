import ViewingBoundary from "@/components/child/ViewingBoundary";
export const dynamic = "force-dynamic";
import "./watch.css";
export default function WatchLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="child-experience">
      {process.env.WATCHNEST_SHARED_IPAD === "1" ? (
        <ViewingBoundary>{children}</ViewingBoundary>
      ) : (
        children
      )}
    </div>
  );
}
