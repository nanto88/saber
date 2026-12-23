# Generates tests/fixtures/forms/create-order-*.html: python3 scripts/gen-selector-fixtures.py tests/fixtures/forms
# The markup imitates a Pixel-style component library (random useId ids, wrapper test-ids,
# ordinal "-mp-button-N" test-ids, portal dropdowns, modal dialog) with neutral names and data.
import os, random, sys

if len(sys.argv) != 2:
    sys.exit("FAIL: missing output folder - run: python3 scripts/gen-selector-fixtures.py tests/fixtures/forms")
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
rnd = random.Random(7)
CONS = "bcdfghjklmnpqrstvwxzBCDFGHJKLMNPQRSTVWXZ"
used = set()


def rid():
    while True:
        t = rnd.choice(CONS) + rnd.choice("aeiouAEIOU" + CONS) + rnd.choice(CONS)
        if t not in used:
            used.add(t)
            return t


def text_field(testid, label, kind="input", placeholder=None, typ=None, required=False, wrapper_testid=False):
    i = rid()
    req = ' <span aria-hidden="true" data-pixel-component="MpRequiredIndicator">*</span>' if required else ""
    ph = f' placeholder="{placeholder}"' if placeholder else ""
    ty = f' type="{typ}"' if typ else ""
    on_wrapper = f' data-testid="{testid}"' if wrapper_testid else ""
    on_control = "" if wrapper_testid else f' data-testid="{testid}"'
    if kind == "textarea":
        ctl = f'<textarea id="{i}" aria-label="{i}-control-label" aria-labelledby="{i}-help-text" data-pixel-component="MpTextarea"{on_control}></textarea>'
    else:
        ctl = f'<input{ph} id="{i}"{" required" if required else ""} aria-label="{i}-control-label" aria-labelledby="{i}-help-text" data-pixel-component="MpInput"{ty}{on_control} value="">'
    return (
        f'<div role="group" data-pixel-component="MpFormControl"{on_wrapper}>'
        f'<label id="{i}-control-label" for="{i}" data-pixel-component="MpFormLabel"> {label}{req}</label>'
        f'<div data-pixel-component="MpBox" role="group">{ctl}</div></div>'
    )


def date_field(testid, label):
    i = rid()
    return (
        f'<div role="group" data-pixel-component="MpFormControl" data-testid="{testid}">'
        f'<label id="{i}-control-label" for="{i}" data-pixel-component="MpFormLabel"> {label} <span aria-hidden="true">*</span></label>'
        f'<div data-pixel-component="MpPopoverTrigger" id="{i}-trigger" aria-haspopup="dialog" aria-controls="{i}">'
        f'<div data-pixel-component="MpBox" role="group"><input placeholder="Select date" id="{i}-input" required aria-label="{i}-control-label" aria-labelledby="{i}-help-text" data-pixel-component="MpInput" autocomplete="off"></div></div>'
        f'<section data-pixel-component="MpPopper" tabindex="-1" aria-hidden="true" role="dialog" aria-modal="false" id="pixel-popper_{i}-content" style="display: none;">'
        f'<div data-pixel-component="MpPopoverPanel" id="{i}-body"><button type="button">Today</button></div></section></div>'
    )


def checkbox(testid, label):
    i = "checkbox-" + "".join(rnd.choice(CONS) for _ in range(4))
    return (
        f'<label data-pixel-component="MpCheckbox" for="{i}" data-testid="{testid}">'
        f'<input type="checkbox" id="{i}" data-pixel-component="MpVisuallyHidden" value="false">'
        f'<div data-pixel-component="MpControlBox" aria-hidden="true"></div><span data-pixel-component="MpBox"> {label} </span></label>'
    )


PRODUCTS = ["Widget A", "Widget B", "Gadget Pro", "Gadget Lite"]


def autocomplete(prefix, placeholder, n, open_list):
    a = f"{prefix}-autocomplete-0-1"
    items = "".join(
        f'<button data-pixel-component="MpPopoverListItem" id="{a}-list-item-{k}" aria-selected="false" role="dropdownitem" tabindex="-1">'
        f'<div data-pixel-component="MpFlex">{p}</div></button>'
        for k, p in enumerate(PRODUCTS)
    )
    style = 'style="display: unset; position: absolute;" data-show=""' if open_list else 'style="display: none;"'
    popper = (
        f'<section data-pixel-component="MpPopper" tabindex="-1" role="dialog" aria-modal="false" id="pixel-popper_{a}-popover-autocomplete-content" {style}>'
        f'<div data-pixel-component="MpPopoverList" id="{a}-popover-autocomplete-list">{items}</div></section>'
    )
    field = (
        f'<td><div role="group" data-pixel-component="MpFormControl"><div data-pixel-component="MpAutocomplete" id="{a}-wrapper">'
        f'<div data-pixel-component="MpPopoverTrigger" id="{a}-popover-autocomplete-trigger" aria-haspopup="dialog">'
        f'<div data-pixel-component="MpBox" role="group"><input placeholder="{placeholder}" id="{a}" aria-label="{a}-control-label" aria-labelledby="{a}-help-text" '
        f'data-pixel-component="MpInput" autocomplete="off" data-testid="order-create-line-items-section-item-new-mp-autocomplete-{n}"></div></div></div></div></td>'
    )
    return field, popper


def page(dropdown_open=False, dialog=False):
    used.clear()
    rnd.seed(7)
    f1, p1 = autocomplete("product", "Select product", 1, open_list=dropdown_open)
    f2, p2 = autocomplete("service", "Select service", 2, open_list=False)
    poppers = [p1, p2]
    rows = [
        '<tr data-pixel-component="MpTableRow" role="group" data-testid="order-create-line-items-section-item-new-1-0">'
        + f1 + f2 + f'<td>{text_field("line-quantity-input", "Quantity", typ="number", placeholder="0")}</td></tr>'
    ]
    fields = [
        text_field("order-number-input", "Order number", required=True),
        text_field("reference-id-input", "Reference ID", wrapper_testid=True),
        text_field("duration-input", "Duration", typ="number", placeholder="0", required=True),
        text_field("free-period-input", "Free period", typ="number", placeholder="0"),
        text_field("discount-percentage-input", "Discount (%)", typ="number"),
        text_field("shipping-fee-input", "Shipping fee", typ="number"),
        text_field("warehouse-input", "Warehouse", placeholder="Select warehouse"),
        text_field("sales-channel-input", "Sales channel", placeholder="Select channel"),
        text_field("tracking-number-input", "Tracking number"),
        text_field("coupon-code-input", "Coupon code"),
        date_field("order-date-input", "Order date"),
        date_field("delivery-date-input", "Delivery date"),
        checkbox("deliver-later-toggle", "Deliver later"),
        checkbox("gift-wrap-toggle", "Gift wrap"),
        text_field("message-input", "Message", kind="textarea", wrapper_testid=True),
        text_field("memo-input", "Memo", kind="textarea", wrapper_testid=True),
    ]
    buttons = "".join(
        f'<button tabindex="0" type="button" data-pixel-component="MpButton" data-testid="order-create-others-section-mp-button-{k}"> {t} </button>'
        for k, t in enumerate(["Add note", "Add attachment", "Add sales representative"], start=1)
    )
    summary = (
        '<div data-pixel-component="MpFlex"><button tabindex="0" type="button" data-pixel-component="MpButton" data-testid="order-create-summary-mp-button-1"> Cancel order </button>'
        '<button tabindex="0" type="button" data-pixel-component="MpButton" data-testid="order-create-summary-mp-button-2"> Submit </button></div>'
    )
    modal = ""
    if dialog:
        modal = (
            '<span id="modal-portal-sZjW"><div data-pixel-component="MpModal" id="active-sZjW"><div data-pixel-component="MpModalOverlay"></div>'
            '<section data-pixel-component="MpModalContent" role="dialog" aria-modal="true" tabindex="-1" id="modal-sZjW" aria-describedby="modal-sZjW-body" aria-labelledby="modal-sZjW-header">'
            '<header id="modal-sZjW-header" data-pixel-component="MpModalHeader"> Submit order? </header>'
            '<div id="modal-sZjW-body"><p>Total</p><p>10.00</p></div>'
            '<div data-pixel-component="MpFlex"><button tabindex="0" type="button" data-pixel-component="MpButton" data-testid="advanced-filter-cancel"> Cancel </button>'
            '<button tabindex="0" type="button" data-pixel-component="MpButton" data-testid="order-create-submit-confirmation-section-mp-button-1"> Submit &amp; send receipt </button></div>'
            "</section></div></span>"
        )
    body = (
        '<div id="__pixel-app" data-pixel-component="ThemeProvider"><main>'
        '<h1>Create order</h1><form>'
        + "".join(fields)
        + buttons
        + '<table data-pixel-component="MpTable"><tbody>'
        + "".join(rows)
        + "</tbody></table>"
        + summary
        + "</form></main></div>"
        + "".join(f"<span>{p}</span>" for p in poppers)
        + modal
    )
    state = "dropdown open" if dropdown_open else "submit dialog open" if dialog else "initial"
    return f"<!-- Synthetic fixture: a create-order form in a Pixel-style component library. State: {state}. -->\n<!doctype html>\n<html><head></head><body>{body}</body></html>\n"


for name, kw in [("initial", {}), ("dropdown-open", {"dropdown_open": True}), ("submit-dialog", {"dialog": True})]:
    with open(os.path.join(out, f"create-order-{name}.html"), "w") as fh:
        fh.write(page(**kw))
print(f"OK: wrote 3 fixtures to {out}")
