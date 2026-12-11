"""Checked on copies of the user's lectures 2026-12-11: a video citation started on the line that best matched the
answer's wording, often 8-16 s away from where the teacher starts on the question's subject ("What is durability?"
at 23:44, cited 23:55; "Now we will discuss the referential constraint" at 34:25, cited 34:40). The citation now
starts where the subject is first said in the cited passage; without a subject in the passage (or for follow-ups),
the time is chosen exactly as before.
"""
from types import SimpleNamespace

from app.api.canonical_query import ESTIMATE_LEAD_SECONDS, _names, _seek_time, _subject_words

# Lecture 7, 34:25-34:56 (translated captions), as stored: text plus [character offset, seconds] per caption.
LINES = [(2065.4, "Now we will discuss the referential constraint"), (2068.4, "This constraint is very important"),
         (2070.9, "From the interview perspective"), (2073.9, "Okay?"), (2074.9, "We will discuss about this later"),
         (2076.9, "So we have discussed this, now when we are discussing about the foreign,"),
         (2080.9, "the two entities, the customer order, I have made two tables,"),
         (2085.9, "for establishing the table, I will use the foreign,"),
         (2088.9, "that the primary of the customer, the primary of the customer,")]
ANSWER = ["Referential constraints, also known as foreign key constraints, are used to establish relationships "
          "between two tables in a database. [1]"]


def passage(lines):
    text, times = "", []
    for t, line in lines:
        if text:
            text += " "
        times.append([len(text), t])
        text += line
    return SimpleNamespace(text=text, metadata={"segment_times": times}), lines[0][0], lines[-1][0] + 5


def subject(query):
    return frozenset(_subject_words(query))


def test_citation_starts_where_the_subject_is_said():
    chunk, start, end = passage(LINES)
    assert _seek_time(chunk, ANSWER, start, end) > 2070                    # before: a later wording match
    assert _seek_time(chunk, ANSWER, start, end, subject("what is referential constraints ??")) == 2065.4


def test_line_naming_more_of_the_subject_wins():
    chunk, start, end = passage([(914.1, "In relation to the model, which is the key?"),
                                 (917.1, "First of all, your super key."),
                                 (919.1, "What is super key? Any permutation, combination of attribute,")])
    assert _seek_time(chunk, ["A super key uniquely identifies each tuple. [1]"], start, end,
                      subject("What is a super key?")) == 917.1


def test_subject_said_later_in_the_passage_moves_the_citation_forward():
    chunk, start, end = passage([(282.9, "There are all the attributes in the table."),
                                 (285.9, "All the columns come in."),
                                 (296.9, "So, what is the degree of table?"),
                                 (300.9, "How many numbers are attribute?")])
    assert _seek_time(chunk, ["The degree is the number of attributes in the table. [1]"], start, end,
                      subject("What is degree and cardinality?")) == 296.9


def test_without_the_subject_in_the_passage_or_for_follow_ups_nothing_changes():
    chunk, start, end = passage(LINES)
    before = _seek_time(chunk, ANSWER, start, end)
    assert _seek_time(chunk, ANSWER, start, end, subject("What is a candidate key?")) == before
    assert _seek_time(chunk, ANSWER, start, end, subject("Explain this simply")) == before
    assert _seek_time(chunk, ANSWER, start, None, subject("what is referential constraints ??")) == start


def test_estimated_timelines_keep_their_lead_in():
    text = ("Today we start the lecture with a short recap of the last class and some announcements for everyone "
            "here. Durability means committed changes survive any crash of the database system afterwards.")
    chunk = SimpleNamespace(text=text, metadata={})
    t = _seek_time(chunk, ["Durability means committed changes survive a crash. [1]"], 100.0, 130.0,
                   subject("What is durability?"))
    assert 100.0 < t < 130.0 - ESTIMATE_LEAD_SECONDS


def test_subject_words_match_closely_not_by_sound():
    assert _names({"constraints"}, "constraint") and _names({"constraint"}, "constraints")
    assert _names({"atomacity"}, "atomicity")                                # one letter off in a transcript
    assert not _names({"consistent"}, "constraint")                          # sounds alike: not the subject
    assert not _names({"keys"}, "super")


def test_words_of_the_materials_title_count_only_without_a_more_specific_word():
    lines = [(971.8, "So, your DBMS has a transaction management component, and it maintains the old state,"),
             (982.8, "The second is your consistency."), (986.0, "Consistency is the property of your integrity")]
    chunk, start, end = passage(lines)
    chunk.metadata["title"] = "Lecture 12_ ACID Properties && Transactions in DBMS"
    answer = ["Consistency keeps the integrity of the database before and after the transaction. [1]"]
    assert _seek_time(chunk, answer, start, end, subject("What is consistency in a transaction?")) == 982.8
    assert _seek_time(chunk, answer, start, end, subject("What is a transaction?")) == 971.8   # nothing more specific
