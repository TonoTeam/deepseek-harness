"""Reconcile the two benchmark CSV files and verify the guest artifacts."""

import csv
import json
from pathlib import Path


ORDERS_PATH = Path("/workspace/orders.csv")
PAYMENTS_PATH = Path("/workspace/payments.csv")
SUMMARY_PATH = Path("/tmp/reconciliation.json")
EXCEPTIONS_PATH = Path("/tmp/exceptions.csv")
EXCEPTION_FIELDS = ["order_id", "reason", "order_cents", "payment_cents"]


def read_amounts(path, amount_field):
    amounts = {}
    with path.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        header = reader.fieldnames or []
        if not {"order_id", amount_field}.issubset(header):
            raise ValueError(f"{path.name} requires order_id and {amount_field} columns")
        for row in reader:
            order_id = row["order_id"]
            if order_id in amounts:
                raise ValueError(f"{path.name} contains a duplicate order ID at line {reader.line_num}")
            amounts[order_id] = int(row[amount_field])
    return header, amounts


def reconcile(
    orders_path=ORDERS_PATH,
    payments_path=PAYMENTS_PATH,
    summary_path=SUMMARY_PATH,
    exceptions_path=EXCEPTIONS_PATH,
):
    """Read and reconcile the CSV inputs, then verify both written artifacts."""
    orders_header, orders = read_amounts(orders_path, "order_cents")
    payments_header, payments = read_amounts(payments_path, "payment_cents")
    exceptions = []
    missing = 0
    mismatches = 0
    for order_id, expected in orders.items():
        received = payments.get(order_id)
        if received is None:
            missing += 1
            exceptions.append([order_id, "missing", str(expected), "0"])
        elif received != expected:
            mismatches += 1
            exceptions.append([order_id, "mismatch", str(expected), str(received)])

    summary = {
        "order_count": len(orders),
        "payment_count": len(payments),
        "order_total_cents": sum(orders.values()),
        "payment_total_cents": sum(payments.values()),
        "missing_payments": missing,
        "amount_mismatches": mismatches,
    }
    summary_path.write_text(json.dumps(summary) + "\n", encoding="utf-8")
    with exceptions_path.open("w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output)
        writer.writerow(EXCEPTION_FIELDS)
        writer.writerows(exceptions)

    written_summary = json.loads(summary_path.read_text(encoding="utf-8"))
    if written_summary != summary or any(type(value) is not int for value in written_summary.values()):
        raise ValueError("Reconciliation summary did not match the written totals")
    with exceptions_path.open(encoding="utf-8", newline="") as source:
        written = csv.reader(source)
        if next(written, None) != EXCEPTION_FIELDS or list(written) != exceptions:
            raise ValueError("Exception CSV did not match the written rows")

    return {
        "orders_header": orders_header,
        "payments_header": payments_header,
        "reconciliation_path": str(summary_path),
        "exceptions_path": str(exceptions_path),
        "exception_row_count": len(exceptions),
        "summary": summary,
        "verified": True,
    }


if __name__ == "__main__":
    print(json.dumps(reconcile(), ensure_ascii=False))
