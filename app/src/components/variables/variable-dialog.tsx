"use client";

import { useCallback, useState, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  FormSheet,
  FormSheetBody,
  FormSheetContent,
  FormSheetDescription,
  FormSheetFooter,
  FormSheetForm,
  FormSheetHeader,
  FormSheetTitle,
} from "@/components/ui/form-sheet";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Info, FileText, Upload, X } from "lucide-react";
import { TYPE_TEXT, VARIABLE_TYPES, typeText } from "@/lib/type-tones";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Variable } from "./schema";
import { MAX_FILE_SIZE } from "@/lib/validations/variable";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type VariableType = "variable" | "secret" | "file";

interface VariableFormData {
  id?: string;
  key: string;
  value: string;
  description: string;
  isSecret: boolean;
  type: VariableType;
}

interface VariableDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  variable?: Variable | null;
  onSuccess: () => void;
  defaultIsSecret?: boolean;
  defaultType?: VariableType;
  canViewSecrets?: boolean;
  initialSecretValue?: string;
}

function toBoolean(value: boolean | string | undefined): boolean {
  return typeof value === 'string' ? value === 'true' : Boolean(value);
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function VariableDialog({
  open,
  onOpenChange,
  projectId,
  variable,
  onSuccess,
  defaultIsSecret = false,
  defaultType,
  canViewSecrets = false,
  initialSecretValue,
}: VariableDialogProps) {
  const initialType: VariableType = defaultType ?? (defaultIsSecret ? 'secret' : 'variable');

  const [formData, setFormData] = useState<VariableFormData>({
    key: '',
    value: '',
    description: '',
    isSecret: defaultIsSecret,
    type: initialType,
  });
  // What the form was opened with, to tell whether closing it would lose anything.
  const [initialData, setInitialData] = useState(formData);
  const loadForm = useCallback((data: VariableFormData) => {
    setFormData(data);
    setInitialData(data);
  }, []);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchingData, setFetchingData] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [secretLoadWarning, setSecretLoadWarning] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Plaintext shown by "Reveal"; an edit that leaves it unchanged must not send it back.
  const revealedValueRef = useRef<string | null>(null);
  // Bumped when the dialog closes so a reveal that finishes later is ignored.
  const revealTokenRef = useRef(0);

  const isEditing = !!variable;
  const isFileType = formData.type === 'file';
  const isSecretType = formData.type === 'secret';
  const isEditingFile = isEditing && variable?.type === 'file';

  useEffect(() => {
    if (!variable || !open) {
      loadForm({
        key: '',
        value: '',
        description: '',
        isSecret: defaultIsSecret,
        type: initialType,
      });
      setSelectedFile(null);
      setSecretLoadWarning(null);
      setRevealed(false);
      revealedValueRef.current = null;
      revealTokenRef.current += 1;
      setRevealing(false);
      setFetchingData(false);
      setErrors({});
      return;
    }

    const abortController = new AbortController();

    const fetchVariable = async () => {
      setFetchingData(true);
      setSecretLoadWarning(null);
      setErrors({});

      try {
        const response = await fetch(
          `/api/projects/${projectId}/variables/${variable.id}`,
          {
            signal: abortController.signal,
            cache: 'no-store',
          }
        );
        const data = await response.json();

        const sourceVariable = data.success && data.data ? data.data : variable;
        const isSecretValue = toBoolean(sourceVariable.isSecret);
        // Secrets made by an older CLI are stored with the type "variable".
        const varType: VariableType = isSecretValue && sourceVariable.type !== 'file' ? 'secret' : sourceVariable.type || 'variable';
        let resolvedValue = '';

        if (varType !== 'file') {
          resolvedValue = isSecretValue ? '' : (sourceVariable.value || '');

          if (isSecretValue) {
            if (canViewSecrets && initialSecretValue) {
              resolvedValue = initialSecretValue;
              revealedValueRef.current = initialSecretValue;
            }
          }
        }

        if (!abortController.signal.aborted) {
          loadForm({
            key: sourceVariable.key,
            value: resolvedValue,
            description: sourceVariable.description || '',
            isSecret: isSecretValue,
            type: varType,
          });
        }
      } catch (error) {
        if (abortController.signal.aborted) {
          return;
        }

        console.error('Error fetching variable:', error);
        const isSecretValue = toBoolean(variable.isSecret);
        if (isSecretValue && canViewSecrets && initialSecretValue) revealedValueRef.current = initialSecretValue;
        const varType: VariableType = isSecretValue && variable.type !== 'file' ? 'secret' : variable.type || 'variable';
        loadForm({
          key: variable.key,
          value: varType === 'file' ? '' : (isSecretValue ? (canViewSecrets ? (initialSecretValue || '') : '') : (variable.value || '')),
          description: variable.description || '',
          isSecret: isSecretValue,
          type: varType,
        });
      } finally {
        if (!abortController.signal.aborted) {
          setFetchingData(false);
        }
      }
    };

    fetchVariable();

    return () => {
      abortController.abort();
    };
  }, [variable, open, projectId, defaultIsSecret, initialType, canViewSecrets, initialSecretValue, loadForm]);

  // Decrypting is audited server-side, so it only happens on an explicit click.
  const revealSecret = async () => {
    if (!variable) return;
    const token = revealTokenRef.current;
    setRevealing(true);
    try {
      const response = await fetch(
        `/api/projects/${projectId}/variables/${variable.id}/decrypt`,
        { method: 'POST', cache: 'no-store' }
      );
      if (!response.ok) {
        setSecretLoadWarning('Could not reveal the secret value. Leave value blank to keep the current secret.');
        return;
      }
      const decryptData = await response.json();
      if (token !== revealTokenRef.current) return;
      const plaintext: string = decryptData?.data?.value || '';
      revealedValueRef.current = plaintext;
      setFormData((current) => ({ ...current, value: plaintext }));
      setInitialData((current) => ({ ...current, value: plaintext }));
      setRevealed(true);
    } catch {
      setSecretLoadWarning('Could not reveal the secret value. Leave value blank to keep the current secret.');
    } finally {
      setRevealing(false);
    }
  };

  const validateForm = () => {
    const newErrors: Record<string, string> = {};

    if (!formData.key.trim()) {
      newErrors.key = "Variable name is required";
    } else if (formData.key.length < 4 || formData.key.length > 20) {
      newErrors.key = "Variable name must be between 4 and 20 characters";
    } else if (!/^[A-Z][A-Z0-9_]*$/.test(formData.key)) {
      newErrors.key = "Variable name must start with a letter and contain only uppercase letters, numbers, and underscores";
    }

    if (isFileType) {
      if (!isEditing && !selectedFile) {
        newErrors.file = "File is required";
      }
      if (selectedFile && selectedFile.size > MAX_FILE_SIZE) {
        newErrors.file = `File size must be less than ${formatFileSize(MAX_FILE_SIZE)}`;
      }
    } else {
      if (!isEditing && !formData.value.trim()) {
        newErrors.value = "Value is required";
      }
    }

    if (formData.description.length > 300) {
      newErrors.description = "Description must be at most 300 characters";
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!validateForm()) {
      return;
    }

    setLoading(true);
    try {
      const url = isEditing
        ? `/api/projects/${projectId}/variables/${variable.id}`
        : `/api/projects/${projectId}/variables`;

      const method = isEditing ? 'PUT' : 'POST';
      const normalizedDescription = formData.description.trim();

      if (isFileType) {
        const body = new FormData();
        body.append('key', formData.key);
        body.append('type', 'file');
        if (isEditing || normalizedDescription) {
          body.append('description', normalizedDescription);
        }
        if (selectedFile) {
          body.append('file', selectedFile);
        }

        const response = await fetch(url, { method, body });
        const data = await response.json();

        if (data.success) {
          toast.success(isEditing ? "File variable updated successfully" : "File variable created successfully");
          onSuccess();
          onOpenChange(false);
        } else {
          handleServerErrors(data);
        }
      } else {
        const payload: Record<string, string | boolean> = {
          key: formData.key,
          // An edit leaves the flag to the server, as someone else may have changed it since this form was opened.
          ...(!isEditing && { isSecret: isSecretType, type: formData.type }),
        };

        if (isEditing || normalizedDescription) {
          payload.description = normalizedDescription;
        }

        const unchangedReveal = formData.value === revealedValueRef.current;
        if (!isEditing || (formData.value.trim() !== '' && !unchangedReveal)) {
          payload.value = formData.value;
          // A value typed as a secret is stored as one, whatever the variable is by now.
          if (isSecretType) payload.isSecret = true;
        }

        const response = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        const data = await response.json();

        if (data.success) {
          toast.success(isEditing ? "Variable updated successfully" : "Variable created successfully");
          onSuccess();
          onOpenChange(false);
        } else {
          handleServerErrors(data);
        }
      }
    } catch (error) {
      console.error("Error saving variable:", error);
      toast.error("Failed to save variable");
    } finally {
      setLoading(false);
    }
  };

  const handleServerErrors = (data: { error?: string; details?: Array<{ path?: string[]; message: string }> }) => {
    if (data.details && Array.isArray(data.details)) {
      const serverErrors: Record<string, string> = {};
      data.details.forEach((error: { path?: string[]; message: string }) => {
        if (error.path && error.path.length > 0) {
          // File metadata is validated server-side from the upload; show it on the upload field.
          const field = ['fileName', 'fileSize', 'mimeType'].includes(error.path[0]) ? 'file' : error.path[0];
          serverErrors[field] = error.message;
        }
      });
      if (Object.keys(serverErrors).length > 0) {
        setErrors(serverErrors);
      } else {
        toast.error(data.error || "Failed to save variable");
      }
    } else {
      toast.error(data.error || "Failed to save variable");
    }
  };

  const handleKeyChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value.toUpperCase();
    setFormData({ ...formData, key: value });
  };

  const handleTypeChange = (type: VariableType) => {
    setFormData({
      ...formData,
      type,
      isSecret: type === 'secret',
      value: type === 'file' ? '' : formData.value,
    });
    if (type !== 'file') {
      setSelectedFile(null);
    }
    setErrors({});
  };

  const handleFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files[0];
    if (file) {
      setSelectedFile(file);
      setErrors((prev) => { const { file: _, ...rest } = prev; return rest; });
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setSelectedFile(file);
      setErrors((prev) => { const { file: _, ...rest } = prev; return rest; });
    }
  };

  const currentType = VARIABLE_TYPES[isFileType ? "file" : isSecretType ? "secret" : "variable"];
  const changed = open && (selectedFile !== null || JSON.stringify(formData) !== JSON.stringify(initialData));
  const { close, dialog } = useDiscardDialog(changed, "This variable", () => onOpenChange(false));
  const typeIcon = <currentType.icon className={`h-5 w-5 ${TYPE_TEXT[currentType.tone]}`} />;

  return (
    <FormSheet open={open} onOpenChange={(next) => !next && close()}>
      <FormSheetContent>
        <FormSheetForm onSubmit={handleSubmit}>
          <FormSheetHeader>
            <FormSheetTitle className="flex items-center gap-2">
              {typeIcon}
              {isEditing ? 'Edit variable' : 'Add variable'}
            </FormSheetTitle>
            <FormSheetDescription>
              {isEditing
                ? 'Update the variable details below.'
                : 'Variables store configuration values for your tests. Regular variables use getVariable(), secrets use getSecret(), and file variables use framework-specific file helpers.'
              }
            </FormSheetDescription>
          </FormSheetHeader>

          <FormSheetBody className="space-y-5">
            {/* Type selector - disabled when editing */}
            <div className="space-y-2">
              <Label className="text-sm font-medium">Type</Label>
              <Select
                value={formData.type}
                onValueChange={(val) => handleTypeChange(val as VariableType)}
                disabled={isEditing || loading || fetchingData}
              >
                <SelectTrigger aria-label="Type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="variable">
                    <span className="flex items-center gap-2">
                      <VARIABLE_TYPES.variable.icon className={`h-4 w-4 ${typeText("variable", "variable")}`} />
                      Variable
                    </span>
                  </SelectItem>
                  <SelectItem value="secret">
                    <span className="flex items-center gap-2">
                      <VARIABLE_TYPES.secret.icon className={`h-4 w-4 ${typeText("variable", "secret")}`} />
                      Secret
                    </span>
                  </SelectItem>
                  <SelectItem value="file">
                    <span className="flex items-center gap-2">
                      <VARIABLE_TYPES.file.icon className={`h-4 w-4 ${typeText("variable", "file")}`} />
                      File
                    </span>
                  </SelectItem>
                </SelectContent>
              </Select>
              {isEditing && (
                <p className="text-xs text-muted-foreground">Type cannot be changed after creation.</p>
              )}
            </div>

            {/* Variable name */}
            <div className="space-y-2">
              <Label htmlFor="key" className="text-sm font-medium">Variable Name *</Label>
              <Input
                id="key"
                placeholder="e.g., API_KEY, TEST_DATA (4-20 chars)"
                value={formData.key}
                onChange={handleKeyChange}
                disabled={loading || fetchingData}
                className={errors.key ? "border-destructive" : ""}
                aria-invalid={Boolean(errors.key)}
                aria-describedby={errors.key ? "key-error" : undefined}
              />
              {errors.key && (
                <p id="key-error" className="text-sm text-destructive">{errors.key}</p>
              )}
              <p className="text-xs text-muted-foreground">
                {formData.key.length}/20 characters (4-20 required, uppercase letters, numbers, and underscores only)
              </p>
            </div>

            {/* Value input for variable/secret OR file upload for file type */}
            {isFileType ? (
              <div className="space-y-2">
                <Label className="text-sm font-medium">File {!isEditing && '*'}</Label>
                {isEditingFile && variable?.fileName && !selectedFile && (
                  <div className="flex items-center gap-2 rounded-md border p-3 bg-muted/50">
                    <FileText className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm">{variable.fileName}</span>
                    {variable.fileSize && (
                      <span className="text-xs text-muted-foreground">({formatFileSize(Number(variable.fileSize))})</span>
                    )}
                    <span className="text-xs text-muted-foreground ml-auto">Select a new file below to replace</span>
                  </div>
                )}
                <div
                  className={`relative flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 transition-colors cursor-pointer has-[input:focus-visible]:ring-[3px] has-[input:focus-visible]:ring-ring/50 ${
                    dragActive
                      ? 'border-primary bg-primary/5'
                      : errors.file
                        ? 'border-destructive'
                        : 'border-muted-foreground/25 hover:border-muted-foreground/50'
                  }`}
                  onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={handleFileDrop}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="sr-only"
                    aria-label="Choose a file"
                    aria-invalid={Boolean(errors.file)}
                    aria-describedby={errors.file ? "file-error" : undefined}
                    // The area around it opens the picker on click; a click on the input already does.
                    onClick={(e) => e.stopPropagation()}
                    accept=".csv,.json,.txt,.tsv,.xml,.yaml,.yml"
                    onChange={handleFileSelect}
                    disabled={loading || fetchingData}
                  />
                  {selectedFile ? (
                    <div className="flex items-center gap-3">
                      <FileText className={`h-8 w-8 ${typeText("variable", "file")}`} />
                      <div>
                        <p className="text-sm font-medium">{selectedFile.name}</p>
                        <p className="text-xs text-muted-foreground">{formatFileSize(selectedFile.size)}</p>
                      </div>
                      <Button
                        aria-label="Remove file"
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = '';
                        }}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : (
                    <>
                      <Upload className="h-8 w-8 text-muted-foreground mb-2" />
                      <p className="text-sm text-muted-foreground">
                        Drag & drop a file here, or click to browse
                      </p>
                      <p className="text-xs text-muted-foreground mt-1">
                        CSV, JSON, TXT, TSV, XML, YAML — up to {formatFileSize(MAX_FILE_SIZE)}
                      </p>
                    </>
                  )}
                </div>
                {errors.file && (
                  <p id="file-error" className="text-sm text-destructive">{errors.file}</p>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="value" className="text-sm font-medium">Value *</Label>
                <Input
                  id="value"
                  type={isSecretType && !revealed ? "password" : "text"}
                  placeholder={isSecretType ? (isEditing ? "Leave blank to keep the current value" : "Enter secret value") : "Enter value"}
                  value={formData.value}
                  onChange={(e) => setFormData({ ...formData, value: e.target.value })}
                  disabled={loading || fetchingData}
                  className={errors.value ? "border-destructive" : ""}
                  aria-invalid={Boolean(errors.value)}
                  aria-describedby={errors.value ? "value-error" : undefined}
                />
                {errors.value && (
                  <p id="value-error" className="text-sm text-destructive">{errors.value}</p>
                )}
                {isEditing && isSecretType && (
                  <p className="text-xs text-muted-foreground">
                    {secretLoadWarning || 'Leave value blank to keep the current secret unchanged.'}
                  </p>
                )}
                {isEditing && isSecretType && canViewSecrets && !revealed && (
                  <Button type="button" variant="outline" size="sm" onClick={revealSecret} disabled={loading || fetchingData || revealing}>
                    {revealing ? 'Revealing...' : 'Reveal current value'}
                  </Button>
                )}
              </div>
            )}

            {/* Description */}
            <div className="space-y-2">
              <Label htmlFor="description" className="text-sm font-medium">Description</Label>
              <Textarea
                id="description"
                placeholder="Describe what this variable is used for (optional, up to 300 characters)..."
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                rows={3}
                disabled={loading || fetchingData}
                className={errors.description ? "border-destructive" : ""}
                aria-invalid={Boolean(errors.description)}
                aria-describedby={errors.description ? "description-error" : undefined}
              />
              {errors.description && (
                <p id="description-error" className="text-sm text-destructive">{errors.description}</p>
              )}
              <p className="text-xs text-muted-foreground">
                {formData.description.length}/300 characters
              </p>
            </div>

            {/* Usage info */}
            <Alert>
              <Info className="h-4 w-4" />
              <AlertDescription className="text-sm">
                {isFileType ? (
                  <>Files are stored securely. In Playwright, use <code className="px-1 py-0.5 bg-muted rounded text-xs">readFile(&apos;{formData.key || 'KEY'}&apos;)</code> to read contents directly. In k6, use <code className="px-1 py-0.5 bg-muted rounded text-xs">open(getFile(&apos;{formData.key || 'KEY'}&apos;))</code> during init context.</>
                ) : isSecretType ? (
                  <>Secrets are encrypted and accessed using <code className="px-1 py-0.5 bg-muted rounded text-xs">getSecret(&apos;{formData.key || 'KEY'}&apos;)</code> in tests. Avoid intentional logging; execution output redaction is applied as an additional protection layer.</>
                ) : (
                  <>Variables are stored in plain text and accessed using <code className="px-1 py-0.5 bg-muted rounded text-xs">getVariable(&apos;{formData.key || 'KEY'}&apos;)</code> in tests.</>
                )}
              </AlertDescription>
            </Alert>
          </FormSheetBody>

          <FormSheetFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={loading || fetchingData}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={loading || fetchingData}
            >
              {loading
                ? (isEditing ? 'Updating...' : 'Creating...')
                : fetchingData
                  ? 'Loading...'
                  : (isEditing ? 'Update variable' : 'Add variable')
              }
            </Button>
          </FormSheetFooter>
        </FormSheetForm>
        {dialog}
      </FormSheetContent>
    </FormSheet>
  );
}
