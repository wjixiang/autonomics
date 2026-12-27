"""Writer macro for local Autonomics citation packets. Never contacts a server."""

import json
import uno
from com.sun.star.beans import PropertyValue

PREFIX = "Autonomics_"
KEY = PREFIX + "packet"


def prop(key, value):
    return PropertyValue(key, 0, value, 0)


def packet(doc):
    props = doc.DocumentProperties.UserDefinedProperties
    if props.PropertySetInfo.hasPropertyByName(KEY):
        return json.loads(props.getPropertyValue(KEY))
    return None


def master(key):
    return "com.sun.star.text.FieldMaster.User." + PREFIX + key.replace("-", "_")


def values(data):
    return {**data["fields"], "bibliography": data["bibliography"]}


def review(doc, data):
    old = packet(doc)
    keys = [c["id"] for c in data["clusters"]]
    if data["schema"] != 1 or not keys or sorted(keys) != sorted(data["fields"]):
        raise ValueError("Invalid citation fields")
    if not old:
        if doc.Text.String or doc.TextFields.createEnumeration().hasMoreElements():
            raise ValueError("Start with a blank Writer document")
        return list(values(data).values())
    if data["id"] != old["id"] or data["version"] != old["version"] + 1:
        raise ValueError("Wrong document or stale version")
    if [(c["id"], c["note"]) for c in old["clusters"]] != [
        (c["id"], c["note"]) for c in data["clusters"]
    ]:
        raise ValueError("Structure changed. Import into a new document.")
    changes = []
    for key, value in values(data).items():
        field = doc.TextFieldMasters.getByName(master(key))
        if len(field.DependentTextFields) != 1 or field.Content != values(old)[key]:
            raise ValueError("Missing, duplicate or changed field: " + key)
        if field.Content != value:
            changes.append(field.Content + " → " + value)
    return changes


def insert(doc, cursor, key, value):
    field = doc.createInstance("com.sun.star.text.TextField.User")
    source = doc.createInstance("com.sun.star.text.FieldMaster.User")
    source.Name = master(key).split(".")[-1]
    source.Content = value
    field.attachTextFieldMaster(source)
    cursor.Text.insertTextContent(cursor, field, False)
    cursor.gotoEnd(False)


def apply_packet(doc, data):
    review(doc, data)
    props = doc.DocumentProperties.UserDefinedProperties
    old = packet(doc)
    payload = json.dumps(data, ensure_ascii=False)
    undo = doc.UndoManager
    undo.enterUndoContext("Autonomics v" + str(data["version"]))
    try:
        if old:
            for key, value in values(data).items():
                doc.TextFieldMasters.getByName(master(key)).Content = value
            props.setPropertyValue(KEY, payload)
        else:
            cursor = doc.Text.createTextCursor()
            for c in data["clusters"]:
                doc.Text.insertString(cursor, c["lead"] + " ", False)
                pos = cursor
                if c["note"]:
                    note = doc.createInstance("com.sun.star.text.Footnote")
                    doc.Text.insertTextContent(cursor, note, False)
                    pos = note.createTextCursor()
                insert(doc, pos, c["id"], data["fields"][c["id"]])
                cursor.gotoEnd(False)
                doc.Text.insertControlCharacter(cursor, 0, False)
            insert(doc, cursor, "bibliography", data["bibliography"])
            props.addProperty(KEY, 128, payload)
        doc.TextFields.refresh()
        doc.setModified(True)
    except Exception:
        if old:
            for key, value in values(old).items():
                doc.TextFieldMasters.getByName(master(key)).Content = value
            props.setPropertyValue(KEY, json.dumps(old))
            doc.TextFields.refresh()
        raise
    finally:
        undo.leaveUndoContext()


def import_citations(*args):
    script = globals()["XSCRIPTCONTEXT"]  # Injected by Writer.
    doc = script.getDocument()
    ctx = script.getComponentContext()
    picker = ctx.ServiceManager.createInstanceWithContext(
        "com.sun.star.ui.dialogs.FilePicker", ctx
    )
    picker.appendFilter("Autonomics", "*.json")
    if not picker.execute():
        return
    with open(uno.fileUrlToSystemPath(picker.Files[0]), encoding="utf8") as source:
        data = json.load(source)
    changes = review(doc, data)
    window = doc.CurrentController.Frame.ContainerWindow
    message = "\n".join(data["warnings"] + changes)
    box = window.Toolkit.createMessageBox(
        window,
        uno.Enum("com.sun.star.awt.MessageBoxType", "QUERYBOX"),
        3,
        "Autonomics v" + str(data["version"]),
        message[:3500] + "\nApply?",
    )
    if box.execute() == 2:
        apply_packet(doc, data)


g_exportedScripts = (import_citations,)
