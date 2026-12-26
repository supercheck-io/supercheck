import { CommandCenter } from "@/components/command-center/command-center";
import { loadCommandCenterSeed } from "@/lib/command-center/load-seed";

export default function HomePage() {
  // Not awaited: the page streams immediately and the data follows in the same response.
  return <CommandCenter seed={loadCommandCenterSeed()} />;
}
