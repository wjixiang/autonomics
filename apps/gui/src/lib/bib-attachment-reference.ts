export const BIB_ATTACHMENT_DRAG_TYPE = "application/x-autonomics-bib-attachment";

export type BibAttachmentBody = {
  article_id: string;
  article_title: string;
  attachment_key: string;
  filename: string;
};

export function readBibAttachmentDrag(data: DataTransfer): BibAttachmentBody | null {
  try {
    const value: Partial<BibAttachmentBody> | null = JSON.parse(data.getData(BIB_ATTACHMENT_DRAG_TYPE));
    if (
      !value
      || typeof value.article_id !== "string" || !value.article_id.trim()
      || typeof value.attachment_key !== "string" || !value.attachment_key.trim()
      || typeof value.article_title !== "string"
      || typeof value.filename !== "string" || !value.filename.trim()
    ) return null;
    const { article_id, article_title, attachment_key, filename } = value;
    return { article_id, article_title, attachment_key, filename };
  } catch {
    return null;
  }
}
