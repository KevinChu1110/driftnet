# Builds the iPhone/Mac "Save to driftnet" shortcut (apps/server/public/save-to-driftnet.shortcut).
# It asks for the save address and a write token on import, so one signed file serves everyone.
# Run on a Mac, with the system Python:
#   /usr/bin/python3 scripts/make-shortcut.py /tmp/unsigned.shortcut
#   shortcuts sign --mode anyone --input /tmp/unsigned.shortcut --output apps/server/public/save-to-driftnet.shortcut
import plistlib, sys, uuid
A = str(uuid.uuid4()).upper()
def tts(s, att=None):
    return {"Value": {"string": s, "attachmentsByRange": att or {}}, "WFSerializationType": "WFTextTokenString"}
def item(key, value):
    return {"WFItemType": 0, "WFKey": tts(key), "WFValue": value}
def dictval(items):
    return {"Value": {"WFDictionaryFieldValueItems": items}, "WFSerializationType": "WFDictionaryFieldValue"}
token_ref = {"{7, 1}": {"OutputUUID": A, "OutputName": "Text", "Type": "ActionOutput"}}
input_ref = {"{0, 1}": {"Type": "ExtensionInput"}}
actions = [
    {"WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
     "WFWorkflowActionParameters": {"UUID": A, "WFTextActionText": ""}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl",
     "WFWorkflowActionParameters": {
        "WFURL": "",
        "WFHTTPMethod": "POST",
        "ShowHeaders": True,
        "WFHTTPHeaders": dictval([item("Authorization", tts("Bearer ￼", token_ref))]),
        "WFHTTPBodyType": "JSON",
        "WFJSONValues": dictval([item("text", tts("￼", input_ref)), item("platform", tts("shortcut"))]),
     }},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.notification",
     "WFWorkflowActionParameters": {"WFNotificationActionTitle": "driftnet", "WFNotificationActionBody": "Saved", "WFNotificationActionSound": False}},
]
wf = {
    "WFWorkflowClientVersion": "2607.0.2",
    "WFWorkflowMinimumClientVersion": 900,
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowIcon": {"WFWorkflowIconStartColor": 463140863, "WFWorkflowIconGlyphNumber": 59446},
    "WFWorkflowTypes": ["ActionExtension"],
    "WFWorkflowInputContentItemClasses": ["WFURLContentItem", "WFSafariWebPageContentItem", "WFArticleContentItem", "WFStringContentItem", "WFRichTextContentItem"],
    "WFWorkflowOutputContentItemClasses": [],
    "WFWorkflowHasShortcutInputVariables": True,
    "WFWorkflowHasOutputFallback": False,
    "WFQuickActionSurfaces": [],
    "WFWorkflowImportQuestions": [
        {"ActionIndex": 0, "Category": "Parameter", "ParameterKey": "WFTextActionText", "DefaultValue": "",
         "Text": "Paste your driftnet token (driftnet → Settings → Access → iPhone Share menu)."},
        {"ActionIndex": 1, "Category": "Parameter", "ParameterKey": "WFURL", "DefaultValue": "",
         "Text": "Paste your driftnet save address (it ends in /api/ingest)."},
    ],
    "WFWorkflowActions": actions,
}
with open(sys.argv[1], "wb") as f:
    plistlib.dump(wf, f, fmt=plistlib.FMT_BINARY)
