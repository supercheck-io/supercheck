import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { extractRequirementsFromDocument } from "@/actions/extract-requirements";
import { UploadDocumentDialog } from "./upload-document-dialog";

jest.mock("@/actions/extract-requirements", () => ({
  extractRequirementsFromDocument: jest.fn(),
}));
jest.mock("@/actions/requirements", () => ({ createRequirement: jest.fn() }));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() } }));

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <UploadDocumentDialog open onOpenChange={jest.fn()} />
    </QueryClientProvider>,
  );
}

function getDropzone() {
  return screen.getByText("Drag & drop your document").closest('[role="presentation"]') as HTMLElement;
}

function testFile(name: string, type: string, size: number) {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function drop(target: HTMLElement, file: File) {
  fireEvent.drop(target, { dataTransfer: { files: [file], types: ["Files"] } });
}

beforeEach(() => {
  jest.clearAllMocks();
});

it("shows the size error and does not upload a file over 10 MB", async () => {
  renderDialog();
  drop(getDropzone(), testFile("spec.pdf", "application/pdf", 11 * 1024 * 1024));

  expect(await screen.findByText("File too large. Maximum size is 10 MB.")).toBeInTheDocument();
  expect(extractRequirementsFromDocument).not.toHaveBeenCalled();
});

it("shows the type error for an unsupported file", async () => {
  renderDialog();
  drop(getDropzone(), testFile("screenshot.png", "image/png", 1024));

  expect(
    await screen.findByText("Unsupported file type. Use PDF, Word (.docx), Markdown or plain text."),
  ).toBeInTheDocument();
  expect(extractRequirementsFromDocument).not.toHaveBeenCalled();
});

it("clears the rejection error and uploads a valid Markdown file", async () => {
  (extractRequirementsFromDocument as jest.Mock).mockResolvedValue({
    success: true,
    requirements: [{ title: "Login works" }],
    documentId: "doc-1",
  });
  renderDialog();

  drop(getDropzone(), testFile("screenshot.png", "image/png", 1024));
  expect(await screen.findByText(/Unsupported file type/)).toBeInTheDocument();

  // The error state replaces the dropzone; Try Again returns to the idle dropzone.
  fireEvent.click(screen.getByRole("button", { name: /try again/i }));
  drop(getDropzone(), testFile("prd.md", "text/markdown", 2048));

  await waitFor(() => expect(extractRequirementsFromDocument).toHaveBeenCalledTimes(1));
  expect(screen.queryByText(/Unsupported file type/)).toBeNull();
  expect(await screen.findByText("Login works")).toBeInTheDocument();
});
