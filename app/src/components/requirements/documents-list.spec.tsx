import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { deleteDocument, getDocument, getDocumentRequirements, getDocuments } from "@/actions/documents";
import { DocumentsList } from "./documents-list";

jest.mock("@/actions/documents", () => ({
  getDocuments: jest.fn(),
  deleteDocument: jest.fn(),
  getDocumentRequirements: jest.fn(),
  getDocument: jest.fn(),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("./upload-document-dialog", () => ({ UploadDocumentDialog: () => null }));

const documentRow = {
  id: "d1",
  name: "Spec.pdf",
  type: "application/pdf",
  uploadedAt: new Date("2026-01-01").toISOString(),
  extractedCount: 2,
  fileSize: 1024,
};

function renderList(props: { canUpload?: boolean; canDelete?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = render(
    <QueryClientProvider client={client}>
      <DocumentsList {...props} />
    </QueryClientProvider>,
  );
  return { client, unmount: view.unmount };
}

function openMenu() {
  const trigger = screen.getAllByRole("button").at(-1)!;
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.keyDown(trigger, { key: "Enter" });
}

beforeEach(() => {
  jest.clearAllMocks();
});

it("hides the empty-state upload action when the user cannot create requirements", async () => {
  (getDocuments as jest.Mock).mockResolvedValue({ success: true, documents: [] });
  const hidden = renderList({ canUpload: false });
  expect(await screen.findByText("No documents uploaded")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /upload document/i })).toBeNull();
  hidden.unmount();

  (getDocuments as jest.Mock).mockResolvedValue({ success: true, documents: [] });
  renderList({ canUpload: true });
  expect(await screen.findByRole("button", { name: /upload document/i })).toBeInTheDocument();
});

it("hides Delete Document when the user cannot delete requirements", async () => {
  (getDocuments as jest.Mock).mockResolvedValue({ success: true, documents: [documentRow] });
  const hidden = renderList({ canDelete: false });
  expect(await screen.findByText("Spec.pdf")).toBeInTheDocument();
  openMenu();
  expect(screen.queryByText("Delete Document")).toBeNull();
  hidden.unmount();

  renderList({ canDelete: true });
  await screen.findAllByText("Spec.pdf");
  openMenu();
  expect(await screen.findByText("Delete Document")).toBeInTheDocument();
});

it("invalidates the requirements cache after deleting a document", async () => {
  (getDocuments as jest.Mock).mockResolvedValue({ success: true, documents: [documentRow] });
  (deleteDocument as jest.Mock).mockResolvedValue({ success: true });
  const { client } = renderList({ canDelete: true });
  const invalidate = jest.spyOn(client, "invalidateQueries");
  expect(await screen.findByText("Spec.pdf")).toBeInTheDocument();
  openMenu();
  fireEvent.click(await screen.findByText("Delete Document"));
  fireEvent.click(await screen.findByRole("button", { name: /^delete$/i }));

  await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith("d1"));
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["requirements"], refetchType: "all" }),
  );
});

it.each([
  ["the server cannot be reached", () => (getDocument as jest.Mock).mockRejectedValue(new Error("offline")), "Could not reach the server. Try again, or reload the page."],
  ["the document was deleted", () => (getDocument as jest.Mock).mockResolvedValue({ success: false, error: "Document not found" }), "Document not found"],
])("says why the details are missing when %s, instead of loading forever", async (_name, arrange, message) => {
  (getDocuments as jest.Mock).mockResolvedValue({ success: true, documents: [documentRow] });
  (getDocumentRequirements as jest.Mock).mockResolvedValue({ success: true, requirements: [] });
  arrange();
  renderList();
  expect(await screen.findByText("Spec.pdf")).toBeInTheDocument();
  openMenu();
  fireEvent.click(await screen.findByText("View Details"));
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
});
