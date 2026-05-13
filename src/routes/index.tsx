import { createFileRoute } from "@tanstack/react-router";
import PdfEditor from "@/components/PdfEditor";

export const Route = createFileRoute("/")({
  component: Index,
});

function Index() {
  return <PdfEditor />;
}
