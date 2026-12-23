/**
 * Notes what the visitor changed in the document's form fields that the
 * server's HTML didn't have. Call it right before a framework takes the page
 * over, and the function it returns once the fields listen: that puts the
 * changes back, with the events typing them would have fired.
 */
export declare function keepTyped(doc?: Document, within?: (field: Element) => boolean): () => void

/** keepTyped() for a page the server rendered. Every caller gets the same function; on other pages it does nothing. */
export declare function keepTypedOnce(): () => void
