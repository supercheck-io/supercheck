import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { extractRequirementsFromDocument } from "@/actions/extract-requirements";
import { createRequirement } from "@/actions/requirements";
import { toast } from "sonner";
import { UploadDocumentDialog } from "./upload-document-dialog";

jest.mock("@/actions/extract-requirements", () => ({
  extractRequirementsFromDocument: jest.fn(),
}));
jest.mock("@/actions/requirements", () => ({ createRequirement: jest.fn() }));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() } }));

jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));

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
  // A rejected file is the user's input, not an app failure.
  expect(screen.getByText("This file can't be uploaded")).toBeInTheDocument();
  expect(screen.queryByText("Something went wrong")).toBeNull();
  expect(extractRequirementsFromDocument).not.toHaveBeenCalled();
});

it("accepts a .markdown file that the browser reports without a Markdown type", async () => {
  (extractRequirementsFromDocument as jest.Mock).mockResolvedValue({ success: true, requirements: [], documentId: "doc-1" });
  renderDialog();
  drop(getDropzone(), testFile("spec.markdown", "application/octet-stream", 2048));
  await waitFor(() => expect(extractRequirementsFromDocument).toHaveBeenCalledTimes(1));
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

it("uploads the valid file of a mixed drop without showing an error", async () => {
  (extractRequirementsFromDocument as jest.Mock).mockResolvedValue({
    success: true,
    requirements: [{ title: "Login works" }],
    documentId: "doc-1",
  });
  renderDialog();
  fireEvent.drop(getDropzone(), {
    dataTransfer: {
      files: [testFile("prd.pdf", "application/pdf", 2048), testFile("screenshot.png", "image/png", 1024)],
      types: ["Files"],
    },
  });
  expect(await screen.findByText("Login works")).toBeInTheDocument();
  expect(extractRequirementsFromDocument).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/Unsupported file type/)).toBeNull();
});

it("asks for one file at a time when two valid files are dropped", async () => {
  renderDialog();
  fireEvent.drop(getDropzone(), {
    dataTransfer: {
      files: [testFile("a.pdf", "application/pdf", 2048), testFile("b.pdf", "application/pdf", 2048)],
      types: ["Files"],
    },
  });
  expect(await screen.findByText("Drop one file at a time.")).toBeInTheDocument();
  expect(extractRequirementsFromDocument).not.toHaveBeenCalled();
});

it("names the type, not the size, for a large file of the wrong type", async () => {
  renderDialog();
  drop(getDropzone(), testFile("huge.png", "image/png", 12 * 1024 * 1024));
  expect(await screen.findByText(/Unsupported file type/)).toBeInTheDocument();
});

it("names each requirement's checkbox and toggles it once per click", async () => {
  (extractRequirementsFromDocument as jest.Mock).mockResolvedValue({
    success: true,
    requirements: [{ title: "Login works" }],
    documentId: "doc-1",
  });
  renderDialog();
  drop(getDropzone(), testFile("prd.md", "text/markdown", 2048));

  const checkbox = await screen.findByRole("checkbox", { name: "Select Login works" });
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  expect(checkbox).not.toBeChecked();
  fireEvent.click(screen.getByText("Login works"));
  expect(checkbox).toBeChecked();
});

it("pins the opened project, and keeps the extracted rows when creating is refused", async () => {
  (extractRequirementsFromDocument as jest.Mock).mockResolvedValue({ success: true, requirements: [{ title: "Login works" }], documentId: "doc-1" });
  (createRequirement as jest.Mock).mockResolvedValue({ id: "", success: false, error: "Project changed in another tab" });
  renderDialog();
  drop(getDropzone(), testFile("prd.md", "text/markdown", 2048));
  await screen.findByText("Login works");
  expect((extractRequirementsFromDocument as jest.Mock).mock.calls[0]![1]).toBe("p1");
  fireEvent.click(screen.getByRole("button", { name: /^create/i }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Project changed in another tab"));
  expect((createRequirement as jest.Mock).mock.calls[0]![1]).toBe("p1");
  expect(screen.getByText("Login works")).toBeInTheDocument();
});
