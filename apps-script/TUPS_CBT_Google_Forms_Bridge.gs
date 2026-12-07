
/**
 * ============================================================
 * TUPS CBT — GOOGLE FORMS INTEGRATION
 * VERSION 1.0 — MULTI-SCHOOL CENTRAL FORMS BRIDGE
 * ============================================================
 *
 * - Supports multiple Google Forms through formId.
 * - Recognises six candidate-name labels.
 * - Normalises case, whitespace and trailing punctuation.
 * - Recognises admission-number label variations.
 * - Identity fields are excluded from exam extraction.
 * - Identity fields may be optional in Google Forms.
 * - Populates identity from the Supabase queue payload.
 * - Rejects ambiguous identity fields.
 * - Uses atomic Supabase queue claiming.
 * - Uses session UUID idempotency.
 * - Preserves retry and incomplete-attempt protection.
 * - Excludes one-option theory questions from objective submissions.
 * - Matches options after collapsing whitespace and submits the exact Google Forms option text.
 * - Temporarily relaxes required unanswered MCQs during submission, restoring settings.
 * - Does not invent or fill missing answers.
 * ============================================================
 */

const CBT_BRIDGE_PROPERTY = "TUPS_CBT_FORMS_BRIDGE_SECRET";
const CBT_SUBMISSION_PREFIX = "TUPS_CBT_SUBMISSION_";
const CBT_BRIDGE_VERSION = "1.0";

const CBT_QUEUE_CONFIG = {
  SUPABASE_URL_PROPERTY: "TUPS_SUPABASE_URL",
  SERVICE_KEY_PROPERTY: "TUPS_SUPABASE_SERVICE_ROLE_KEY",

  CLAIM_RPC: "tups_claim_forms_submission",
  COMPLETE_RPC: "tups_complete_forms_submission",
  FAIL_RPC: "tups_fail_forms_submission",

  LEASE_MINUTES: 5,
  MAX_ATTEMPTS: 5,
  RETRY_MINUTES: 5,

  WORKER_HANDLER: "runFormsQueueWorker"
};


/**
 * 1. INITIALIZE BRIDGE SECRET
 *
 * Do not run this if your existing bridge secret works.
 * Running it again rotates the secret.
 */
function setupBridgeSecret() {
  const secret =
    Utilities.getUuid().replace(/-/g, "") +
    Utilities.getUuid().replace(/-/g, "");

  PropertiesService.getScriptProperties()
    .setProperty(CBT_BRIDGE_PROPERTY, secret);

  Logger.log("TUPS CBT BRIDGE SECRET:");
  Logger.log(secret);
  Logger.log(
    "Copy this value into Supabase as TUPS_FORMS_BRIDGE_SECRET."
  );

  return "Bridge secret generated and saved.";
}


/**
 * 2. GOOGLE FORMS ACCESS
 */
function openFormByReference(reference) {
  if (
    typeof reference !== "string" ||
    !reference.trim()
  ) {
    throw new Error(
      "A Google Forms editor URL or Form ID is required."
    );
  }

  const value = reference.trim();
  let formId = value;

  const match = value.match(
    /docs\.google\.com\/forms\/d\/([a-zA-Z0-9_-]+)/
  );

  if (match) formId = match[1];

  if (!/^[a-zA-Z0-9_-]{10,}$/.test(formId)) {
    throw new Error(
      "The Google Forms URL or ID is invalid."
    );
  }

  return FormApp.openById(formId);
}


/**
 * 3. IDENTITY LABEL NORMALISATION
 *
 * Candidate name labels:
 * Name
 * Full Name
 * Student Name
 * Candidate Name
 * Student Full Name
 * Candidate Full Name
 *
 * Admission labels:
 * Admission Number
 * Admission No
 * Admission N0
 * Admission NO
 *
 * Matching ignores:
 * - Uppercase/lowercase differences.
 * - Spaces, tabs and line breaks.
 * - Non-breaking spaces.
 * - Zero-width characters.
 * - Trailing punctuation.
 *
 * Examples that all match:
 * Candidate Full Name
 * CANDIDATE FULL NAME
 * Candidate   Full   Name
 * CandidateFullName
 *   candidate full name:
 */


/**
 * Normalises ordinary question text.
 *
 * Used for examination question and option matching.
 * It collapses whitespace but preserves word separation.
 */
function normalizeQuestionText(value) {
  return String(value || "")
    .replace(/[\s\u00A0]+/g, " ")
    .trim()
    .toLowerCase();
}


/**
 * Normalises identity labels.
 *
 * Unlike ordinary question matching, all whitespace
 * is removed so that labels with or without spaces match.
 */
function normalizeIdentityLabel(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\s\u00A0]+/g, "")
    .replace(/[.:：?!。、,;]+$/g, "")
    .trim();
}


/**
 * Returns the identity type represented by a label.
 */
function getIdentityLabelType(value) {
  const label = normalizeIdentityLabel(value);

  const nameLabels = [
    "name",
    "fullname",
    "studentname",
    "candidatename",
    "studentfullname",
    "candidatefullname"
  ];

  const admissionLabels = [
    "admissionnumber",
    "admissionno",
    "admissionn0"
  ];

  if (nameLabels.indexOf(label) !== -1) {
    return "fullName";
  }

  if (admissionLabels.indexOf(label) !== -1) {
    return "admissionNo";
  }

  return null;
}


/**
 * 4. FIND AND VALIDATE IDENTITY QUESTIONS
 *
 * Both fields must be Short answer questions.
 *
 * They do NOT need to be marked Required.
 * The bridge supplies their values from Supabase.
 *
 * Duplicate matching identity questions are rejected.
 *
 * The old item-ID fallback is restricted to the
 * original configured test Form only.
 */
function getIdentityTextItems(form) {
  const items = form.getItems();
  const textItems = items.filter(function(item) { return item.getType() === FormApp.ItemType.TEXT; });
  const fullNameMatches = textItems.filter(function(item) { return getIdentityLabelType(item.getTitle()) === "fullName"; });
  const admissionMatches = textItems.filter(function(item) { return getIdentityLabelType(item.getTitle()) === "admissionNo"; });
  if (fullNameMatches.length > 1) throw new Error("Multiple candidate-name questions were found. Keep only one recognised name question.");
  if (admissionMatches.length > 1) throw new Error("Multiple admission-number questions were found. Keep only one recognised admission question.");
  if (!fullNameMatches.length) throw new Error("Candidate name question was not found. Use a recognised name label.");
  if (!admissionMatches.length) throw new Error("Admission number question was not found. Use Admission Number, Admission No or Admission N0.");
  if (String(fullNameMatches[0].getId()) === String(admissionMatches[0].getId())) throw new Error("Candidate name and admission number cannot use the same question.");
  return { fullName: fullNameMatches[0].asTextItem(), admissionNo: admissionMatches[0].asTextItem() };
}


/**
 * 5. EXTRACT FORM QUESTIONS
 *
 * Identity questions are excluded completely.
 */
function getGoogleFormOwnerEmail(formId) {
  const endpoint = "https://www.googleapis.com/drive/v3/files/" +
    encodeURIComponent(formId) +
    "?fields=id,mimeType,owners(emailAddress)&supportsAllDrives=true";
  const response = UrlFetchApp.fetch(endpoint, {
    method: "get",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  const status = response.getResponseCode();
  if (status < 200 || status >= 300) {
    throw new Error("Google Drive could not verify the Form owner (HTTP " + status + ").");
  }
  const file = JSON.parse(response.getContentText() || "{}");
  if (file.mimeType !== "application/vnd.google-apps.form") {
    throw new Error("The supplied Google Drive file is not a Google Form.");
  }
  const owners = Array.isArray(file.owners) ? file.owners : [];
  const ownerEmail = owners.length && owners[0].emailAddress
    ? String(owners[0].emailAddress).trim().toLowerCase()
    : "";
  if (!ownerEmail) {
    throw new Error("Google Drive did not return an owner email for this Form. Ask TUPS support to verify the Form ownership.");
  }
  return ownerEmail;
}


function getGoogleFormsApiItems(formId) {
  const endpoint = "https://forms.googleapis.com/v1/forms/" + encodeURIComponent(formId);
  const response = UrlFetchApp.fetch(endpoint, {
    method: "get",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  const status = response.getResponseCode();
  if (status < 200 || status >= 300) throw new Error("Google Forms API could not read question image metadata (HTTP " + status + ").");
  const parsed = JSON.parse(response.getContentText() || "{}");
  return Array.isArray(parsed.items) ? parsed.items : [];
}

function getImageContentUri(apiItem) {
  if (!apiItem) return "";
  const image = (
    (apiItem.questionItem && apiItem.questionItem.image) ||
    (apiItem.questionItem && apiItem.questionItem.question && apiItem.questionItem.question.image) ||
    (apiItem.imageItem && apiItem.imageItem.image) ||
    apiItem.image
  );
  return image && typeof image.contentUri === "string" ? image.contentUri : "";
}

function storeQuestionImageBytes(bytes, contentType, schoolId, examId, itemId) {
  const config = getQueueWorkerConfig();
  const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };
  const normalizedType = String(contentType || "").split(";")[0].trim().toLowerCase();
  const extension = extensions[normalizedType];
  if (!extension) throw new Error("The image attached to question " + itemId + " has an unsupported image format.");
  if (!bytes || !bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("The image attached to question " + itemId + " is empty or exceeds the 8 MB limit.");
  const safeItemId = String(itemId).replace(/[^A-Za-z0-9_-]/g, "_");
  const objectPath = schoolId + "/" + examId + "/" + safeItemId + "." + extension;
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const upload = UrlFetchApp.fetch(config.url + "/storage/v1/object/question-images/" + encodedPath, {
    method: "post",
    contentType: normalizedType,
    headers: { apikey: config.serviceKey, Authorization: "Bearer " + config.serviceKey, "x-upsert": "true" },
    payload: bytes,
    muteHttpExceptions: true
  });
  const uploadStatus = upload.getResponseCode();
  if (uploadStatus < 200 || uploadStatus >= 300) throw new Error("TUPS Storage could not save the image for question " + itemId + " (HTTP " + uploadStatus + ").");
  return objectPath;
}

function uploadQuestionImageToTups(contentUri, schoolId, examId, itemId) {
  if (!contentUri) return null;
  let response = UrlFetchApp.fetch(contentUri, { method: "get", muteHttpExceptions: true, followRedirects: true });
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    response = UrlFetchApp.fetch(contentUri, {
      method: "get",
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true,
      followRedirects: true
    });
  }
  const status = response.getResponseCode();
  if (status < 200 || status >= 300) throw new Error("Unable to download the image attached to question " + itemId + " (HTTP " + status + ").");
  const headers = response.getHeaders();
  const contentType = String(headers["Content-Type"] || headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  return storeQuestionImageBytes(response.getContent(), contentType, schoolId, examId, itemId);
}

function uploadQuestionImageBlobToTups(blob, schoolId, examId, itemId) {
  if (!blob) return null;
  const contentType = typeof blob.getContentType === "function" ? blob.getContentType() : "";
  const bytes = typeof blob.getBytes === "function" ? blob.getBytes() : null;
  return storeQuestionImageBytes(bytes, contentType, schoolId, examId, itemId);
}

/**
 * Extract questions under the central TUPS Google account.
 * Image files are copied to the private school/exam Storage folder.
 */
function extractFormQuestions(formReference, schoolId, examId, expectedOwnerEmails) {
  if (!/^[0-9a-f-]{36}$/i.test(String(schoolId || "")) || !/^[0-9a-f-]{36}$/i.test(String(examId || ""))) throw new Error("A valid school and examination context is required.");
  const form = openFormByReference(formReference);
  const ownerEmail = getGoogleFormOwnerEmail(form.getId());
  const approvedOwners = Array.isArray(expectedOwnerEmails)
    ? expectedOwnerEmails.map(function(email) { return String(email).trim().toLowerCase(); })
    : [];
  if (!approvedOwners.length || !approvedOwners.includes(ownerEmail)) {
    throw new Error("This Google Form is not owned by a Google account approved for this school.");
  }
  const items = form.getItems();
  const apiItems = getGoogleFormsApiItems(form.getId());
  const apiItemMap = {};
  apiItems.forEach(function(apiItem) { apiItemMap[String(apiItem.itemId)] = apiItem; });
  // Forms API and FormApp usually share item IDs. Keep the API array as a
  // positional fallback in case an imported/legacy Form exposes different IDs.
  function getApiItemForFormItem(formItem) {
    const byId = apiItemMap[String(formItem.getId())];
    if (byId) return byId;
    const index = Number(formItem.getIndex());
    return Number.isInteger(index) && index >= 0 ? (apiItems[index] || null) : null;
  }
  const questions = [];
  const unsupportedItems = [];
  const identityItems = getIdentityTextItems(form);
  // Google Forms can represent an image either inside a questionItem or as a
  // separate IMAGE item immediately before the multiple-choice question.
  // Keep the latter ready for the next MCQ so both layouts are imported.
  let pendingQuestionImageUri = "";
  let pendingQuestionImageBlob = null;
  const textFields = items.filter(function(item) { return item.getType() === FormApp.ItemType.TEXT; }).map(function(item) {
    const identityType = getIdentityLabelType(item.getTitle());
    return { key: identityType || "other", itemId: String(item.getId()), title: item.getTitle() || "", question_type: "TEXT", is_required: item.asTextItem().isRequired() };
  });

  items.forEach(function(item) {
    const itemType = item.getType();
    const itemId = String(item.getId());

    if (itemId === String(identityItems.fullName.getId()) || itemId === String(identityItems.admissionNo.getId())) {
      pendingQuestionImageUri = "";
      pendingQuestionImageBlob = null;
      return;
    }

    if (itemType === FormApp.ItemType.PAGE_BREAK) {
      pendingQuestionImageUri = "";
      pendingQuestionImageBlob = null;
      return;
    }

    if (itemType === FormApp.ItemType.IMAGE) {
      // Read the image directly from FormApp instead of depending only on the
      // Forms API item-ID join. This is the authoritative image blob.
      pendingQuestionImageBlob = item.asImageItem().getImage();
      pendingQuestionImageUri = getImageContentUri(getApiItemForFormItem(item));
      return;
    }

    if (itemType !== FormApp.ItemType.MULTIPLE_CHOICE) {
      pendingQuestionImageUri = "";
      pendingQuestionImageBlob = null;
      if (itemType !== FormApp.ItemType.TEXT) unsupportedItems.push({ itemId: itemId, title: item.getTitle() || "", type: String(itemType) });
      return;
    }

    const mcItem = item.asMultipleChoiceItem();
    const choices = mcItem.getChoices().map(function(choice) { return { value: choice.getValue(), isCorrect: choice.isCorrectAnswer() }; });
    const points = Number(mcItem.getPoints()) || 0;
    const apiItem = getApiItemForFormItem(item);
    const inlineImageUri = getImageContentUri(apiItem);
    const questionImagePath = inlineImageUri
      ? uploadQuestionImageToTups(inlineImageUri, schoolId, examId, itemId)
      : (pendingQuestionImageBlob
          ? uploadQuestionImageBlobToTups(pendingQuestionImageBlob, schoolId, examId, itemId)
          : (pendingQuestionImageUri ? uploadQuestionImageToTups(pendingQuestionImageUri, schoolId, examId, itemId) : null));
    pendingQuestionImageUri = "";
    pendingQuestionImageBlob = null;
    questions.push({
      itemId: String(item.getId()),
      question: item.getTitle() || "",
      type: "MULTIPLE_CHOICE",
      required: mcItem.isRequired(),
      points: points,
      options: choices,
      questionImagePath: questionImagePath
    });
  });

  const candidateFields = [
    { key: "full_name", itemId: String(identityItems.fullName.getId()), title: identityItems.fullName.getTitle(), question_type: "TEXT", is_required: identityItems.fullName.isRequired() },
    { key: "admission_number", itemId: String(identityItems.admissionNo.getId()), title: identityItems.admissionNo.getTitle(), question_type: "TEXT", is_required: identityItems.admissionNo.isRequired() }
  ];

  return {
    success: true,
    formTitle: form.getTitle(),
    formId: form.getId(),
    ownerEmail: ownerEmail,
    isQuiz: form.isQuiz(),
    totalFormItems: items.length,
    totalExtractedQuestions: questions.length,
    unsupportedQuestionCount: unsupportedItems.length,
    totalMarks: questions.reduce(function(total, question) { return total + (question.options.length === 1 ? 0 : Number(question.points || 0)); }, 0),
    questions: questions,
    unsupportedItems: unsupportedItems,
    candidate_fields: candidateFields,
    text_fields: textFields,
    extractedAt: new Date().toISOString()
  };
}


/**
 * 6. SUBMISSION IDEMPOTENCY
 */
function getSubmissionPropertyKey(idempotencyKey) {
  if (
    typeof idempotencyKey !== "string" ||
    !/^[A-Za-z0-9_-]{8,160}$/.test(idempotencyKey)
  ) {
    throw new Error(
      "A valid idempotencyKey is required."
    );
  }

  return CBT_SUBMISSION_PREFIX + idempotencyKey;
}


/**
 * 7. SUBMIT CANDIDATE ANSWERS TO GOOGLE FORMS
 */
function submitCandidateAnswers(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Submission payload is missing.");
  }

  if (
    !payload.candidate ||
    typeof payload.candidate !== "object"
  ) {
    throw new Error("Candidate information is missing.");
  }

  const fullName =
    String(payload.candidate.fullName || "").trim();

  const admissionNo =
    String(payload.candidate.admissionNo || "").trim();

  if (!fullName) {
    throw new Error("Candidate full name is required.");
  }

  if (!admissionNo) {
    throw new Error("Candidate admission number is required.");
  }

  if (!Array.isArray(payload.answers)) {
    throw new Error("Candidate answers must be an array.");
  }

  const propertyKey = getSubmissionPropertyKey(
    payload.idempotencyKey
  );

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);

  try {
    const properties =
      PropertiesService.getScriptProperties();

    const existingResponseId =
      properties.getProperty(propertyKey);

    if (existingResponseId) {
      return {
        success: true,
        alreadySubmitted: true,
        formId: payload.formId,
        responseId: existingResponseId,
        candidate: {
          fullName: fullName,
          admissionNo: admissionNo
        },
        message:
          "This session was already submitted. Existing response returned.",
        timestamp: new Date().toISOString()
      };
    }

    if (!payload.formId) throw new Error("Google Form ID is required.");
    const form = openFormByReference(payload.formId);

    const identityItems = getIdentityTextItems(form);
    const items = form.getItems();
    const questionMap = {};

    items.forEach(function(item) {
      if (item.getType() === FormApp.ItemType.MULTIPLE_CHOICE) {
        const mcItem = item.asMultipleChoiceItem();
        // One-option MCQs are theory questions: never treat them as objective answers.
        if (mcItem.getChoices().length > 1) {
          questionMap[String(item.getId())] = item;
        }
      }
    });

    const answerMap = {};

    payload.answers.forEach(function(answer) {
      if (!answer || answer.itemId === undefined) {
        throw new Error(
          "An answer is missing its question item ID."
        );
      }

      const itemId = String(answer.itemId);

      if (!questionMap[itemId]) {
        throw new Error(
          "Unknown question item ID: " + itemId
        );
      }

      if (
        Object.prototype.hasOwnProperty.call(
          answerMap,
          itemId
        )
      ) {
        throw new Error(
          "Duplicate answer for item ID: " + itemId
        );
      }

      const item = questionMap[itemId];
      const mcItem = item.asMultipleChoiceItem();
      const selectedAnswer = answer.selectedAnswer;

      if (
        typeof selectedAnswer !== "string" ||
        selectedAnswer.trim() === ""
      ) {
        throw new Error(
          "Invalid selected answer for: " + item.getTitle()
        );
      }

      const validOptions = mcItem.getChoices().map(
        function(choice) {
          return choice.getValue();
        }
      );

      const matchedOption = validOptions.find(function(option) {
        return normalizeQuestionText(option) ===
          normalizeQuestionText(selectedAnswer);
      });

      if (matchedOption === undefined) {
        throw new Error(
          "Invalid option selected for: " + item.getTitle()
        );
      }

      // Store the exact option text from Google Forms, not the CBT copy.
      answerMap[itemId] = matchedOption;
    });

    // Every required MCQ must have a valid answer.
    Object.keys(questionMap).forEach(function(itemId) {
      const item = questionMap[itemId];
      const mcItem = item.asMultipleChoiceItem();

      if (
        mcItem.isRequired() &&
        !Object.prototype.hasOwnProperty.call(
          answerMap,
          itemId
        )
      ) {
        throw new Error(
          "Missing required answer for: " + item.getTitle()
        );
      }
    });

    const formResponse = form.createResponse();

    // Identity is populated from the Supabase candidate payload.
    // Students do not provide these values.
    formResponse.withItemResponse(
      identityItems.fullName.createResponse(fullName)
    );

    formResponse.withItemResponse(
      identityItems.admissionNo.createResponse(admissionNo)
    );

    Object.keys(answerMap).forEach(function(itemId) {
      const mcItem =
        questionMap[itemId].asMultipleChoiceItem();

      formResponse.withItemResponse(
        mcItem.createResponse(answerMap[itemId])
      );
    });

    // Google Forms refuses to submit a response when an unanswered item is Required.
    // Temporarily disable Required only for unanswered multiple-choice items (including
    // single-option theory questions), submit the objective-only response, then restore
    // each item's original Required setting immediately. The script lock prevents another
    // bridge submission from overlapping this temporary form-setting change.
    const temporarilyRelaxedItems = [];
    let submittedResponse;
    try {
      items.forEach(function(item) {
        if (item.getType() !== FormApp.ItemType.MULTIPLE_CHOICE) return;
        const mcItem = item.asMultipleChoiceItem();
        const itemId = String(item.getId());
        if (mcItem.isRequired() && !Object.prototype.hasOwnProperty.call(answerMap, itemId)) {
          temporarilyRelaxedItems.push({ item: mcItem, required: mcItem.isRequired() });
          mcItem.setRequired(false);
        }
      });
      try {
        submittedResponse = formResponse.submit();
      } catch (submitError) {
        // Temporary diagnostic: only emit answer/item details when Forms rejects submission.
        Logger.log("GOOGLE FORMS SUBMIT DIAGNOSTIC — submission rejected");
        Object.keys(answerMap).forEach(function(itemId) {
          const diagnosticItem = questionMap[itemId].asMultipleChoiceItem();
          Logger.log(JSON.stringify({
            itemId: itemId,
            questionTitle: diagnosticItem.getTitle(),
            submittedChoice: answerMap[itemId],
            formChoices: diagnosticItem.getChoices().map(function(choice) {
              return choice.getValue();
            })
          }));
        });
        throw submitError;
      }
    } finally {
      temporarilyRelaxedItems.forEach(function(entry) {
        entry.item.setRequired(entry.required);
      });
    }
    const responseId = submittedResponse.getId();

    properties.setProperty(propertyKey, responseId);

    const result = {
      success: true,
      alreadySubmitted: false,
      formTitle: form.getTitle(),
      formId: form.getId(),
      responseId: responseId,
      candidate: {
        fullName: fullName,
        admissionNo: admissionNo
      },
      submittedQuestions: Object.keys(answerMap).length,
      timestamp: new Date().toISOString()
    };

    Logger.log(JSON.stringify(result, null, 2));
    return result;

  } finally {
    lock.releaseLock();
  }
}


/**
 * 8. SUPABASE QUEUE CONFIGURATION
 */
function getQueueWorkerConfig() {
  const properties =
    PropertiesService.getScriptProperties();

  const supabaseUrl = String(
    properties.getProperty(
      CBT_QUEUE_CONFIG.SUPABASE_URL_PROPERTY
    ) || ""
  ).trim().replace(/\/+$/, "");

  const serviceKey = String(
    properties.getProperty(
      CBT_QUEUE_CONFIG.SERVICE_KEY_PROPERTY
    ) || ""
  ).trim();

  if (!supabaseUrl || !serviceKey) {
    throw new Error(
      "Queue worker configuration is incomplete. Set TUPS_SUPABASE_URL and TUPS_SUPABASE_SERVICE_ROLE_KEY in Script Properties."
    );
  }

  if (!/^https:\/\/[a-zA-Z0-9.-]+$/.test(supabaseUrl)) {
    throw new Error("Supabase URL is invalid.");
  }

  return {
    url: supabaseUrl,
    serviceKey: serviceKey
  };
}


/**
 * 9. CALL SUPABASE RPC
 */
function callSupabaseQueueRpc(functionName, body) {
  const config = getQueueWorkerConfig();

  const url =
    config.url +
    "/rest/v1/rpc/" +
    encodeURIComponent(functionName);

  const response = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    headers: {
      apikey: config.serviceKey,
      Authorization: "Bearer " + config.serviceKey
    },
    payload: JSON.stringify(body || {}),
    muteHttpExceptions: true
  });

  const statusCode = response.getResponseCode();
  const responseText = response.getContentText();

  let parsed;

  try {
    parsed = responseText
      ? JSON.parse(responseText)
      : null;
  } catch (error) {
    throw new Error(
      "Supabase returned an unreadable response. HTTP " +
      statusCode
    );
  }

  if (statusCode < 200 || statusCode >= 300) {
    const message =
      parsed && (parsed.message || parsed.error)
        ? parsed.message || parsed.error
        : responseText;

    throw new Error(
      "Supabase RPC failed (" +
      statusCode +
      "): " +
      String(message).slice(0, 1000)
    );
  }

  return parsed;
}


/**
 * 10. QUESTION MATCHING
 */
function getFormOptionValues(item) {
  return item.asMultipleChoiceItem()
    .getChoices()
    .map(function(choice) {
      return normalizeQuestionText(choice.getValue());
    });
}


function sameOrderedOptions(first, second) {
  if (
    !Array.isArray(first) ||
    !Array.isArray(second) ||
    first.length !== second.length
  ) {
    return false;
  }

  for (let i = 0; i < first.length; i++) {
    if (
      normalizeQuestionText(first[i]) !==
      normalizeQuestionText(second[i])
    ) {
      return false;
    }
  }

  return true;
}


function mapQueueAnswersToFormItems(form, queueAnswers) {
  if (!Array.isArray(queueAnswers)) {
    throw new Error(
      "ADMIN_REVIEW: Queue question data is missing."
    );
  }

  // Validate identity fields exist and are unambiguous.
  getIdentityTextItems(form);

  const formQuestions = form.getItems().filter(
    function(item) {
      if (item.getType() !== FormApp.ItemType.MULTIPLE_CHOICE) {
        return false;
      }
      // One-option MCQs are paper theory questions and must not be mapped.
      return item.asMultipleChoiceItem().getChoices().length > 1;
    }
  );

  const mappedAnswers = [];
  const matchedFormItemIds = {};

  queueAnswers.forEach(function(question) {
    if (!question || !question.questionText) {
      throw new Error(
        "ADMIN_REVIEW: A queued question has no question text."
      );
    }

    if (!Array.isArray(question.options)) {
      throw new Error(
        "ADMIN_REVIEW: Question options are missing for " +
        question.questionText
      );
    }

    const expectedTitle =
      normalizeQuestionText(question.questionText);

    const matches = formQuestions.filter(function(item) {
      const titleMatches =
        normalizeQuestionText(item.getTitle()) ===
        expectedTitle;

      if (!titleMatches) return false;

      return sameOrderedOptions(
        question.options,
        getFormOptionValues(item)
      );
    });

    if (matches.length === 0) {
      throw new Error(
        "ADMIN_REVIEW: No unique Google Forms match for question: " +
        question.questionText
      );
    }

    if (matches.length > 1) {
      throw new Error(
        "ADMIN_REVIEW: Multiple Google Forms questions match: " +
        question.questionText
      );
    }

    const matchedItem = matches[0];
    const itemId = String(matchedItem.getId());

    if (matchedFormItemIds[itemId]) {
      throw new Error(
        "ADMIN_REVIEW: More than one queued question maps to the same Google Forms item."
      );
    }

    matchedFormItemIds[itemId] = true;

    const selectedAnswer = question.selectedAnswer;

    if (
      selectedAnswer === null ||
      selectedAnswer === undefined ||
      String(selectedAnswer).trim() === ""
    ) {
      if (
        question.required === true ||
        matchedItem.asMultipleChoiceItem().isRequired()
      ) {
        throw new Error(
          "ADMIN_REVIEW: Missing required answer for: " +
          question.questionText
        );
      }

      return;
    }

    const validOptions = matchedItem
      .asMultipleChoiceItem()
      .getChoices()
      .map(function(choice) {
        return choice.getValue();
      });

    const matchedOption = validOptions.find(function(option) {
      return normalizeQuestionText(option) ===
        normalizeQuestionText(selectedAnswer);
    });

    if (matchedOption === undefined) {
      throw new Error(
        "ADMIN_REVIEW: Candidate answer is not a valid Google Forms option for: " +
        question.questionText
      );
    }

    mappedAnswers.push({
      itemId: itemId,
      // Use the exact option text stored in the Google Form.
      selectedAnswer: matchedOption
    });
  });

  // Do not require every Form objective item to appear in this exam; the CBT may use a subset.

  return mappedAnswers;
}


/**
 * 11. QUEUE FAILURE HANDLING
 */
function markQueueJobFailed(job, errorMessage) {
  const message = String(
    errorMessage || "Unknown worker error."
  ).slice(0, 3500);

  const isAdminReview =
    message.indexOf("ADMIN_REVIEW:") === 0;

  const attemptCount =
    Number(job.attempt_count || 0);

  let retryAt = null;

  if (
    !isAdminReview &&
    attemptCount < CBT_QUEUE_CONFIG.MAX_ATTEMPTS
  ) {
    retryAt = new Date(
      Date.now() +
      CBT_QUEUE_CONFIG.RETRY_MINUTES * 60 * 1000
    ).toISOString();
  }

  return callSupabaseQueueRpc(
    CBT_QUEUE_CONFIG.FAIL_RPC,
    {
      p_queue_id: job.id,
      p_error: message,
      p_retry_at: retryAt
    }
  );
}


/**
 * Revalidate the current school and Google Form owner immediately before
 * sending a queued candidate response. This deliberately reads the live
 * school allowlist instead of trusting the extraction-time snapshot.
 */
function verifyQueuedFormOwner(formId, schoolId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(schoolId || ""))) {
    throw new Error("ADMIN_REVIEW: The queued submission has no valid school ID.");
  }

  const config = getQueueWorkerConfig();
  const endpoint = config.url +
    "/rest/v1/schools?id=eq." + encodeURIComponent(schoolId) +
    "&select=id,status,google_form_owner_emails";

  const response = UrlFetchApp.fetch(endpoint, {
    method: "get",
    headers: {
      apikey: config.serviceKey,
      Authorization: "Bearer " + config.serviceKey,
      Accept: "application/json"
    },
    muteHttpExceptions: true
  });

  const statusCode = response.getResponseCode();
  const responseText = response.getContentText();
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error("Unable to revalidate the school's Google Form owner approval (HTTP " + statusCode + ").");
  }

  let rows;
  try {
    rows = JSON.parse(responseText || "[]");
  } catch (error) {
    throw new Error("Supabase returned an unreadable school approval record.");
  }

  if (!Array.isArray(rows) || rows.length !== 1 || rows[0].status !== "active") {
    throw new Error("ADMIN_REVIEW: The school is unavailable or suspended. The queued Form response was not submitted.");
  }

  const approvedOwners = Array.isArray(rows[0].google_form_owner_emails)
    ? rows[0].google_form_owner_emails.map(function(email) {
        return String(email || "").trim().toLowerCase();
      }).filter(Boolean)
    : [];

  const actualOwner = getGoogleFormOwnerEmail(formId);
  if (!approvedOwners.length || approvedOwners.indexOf(actualOwner) === -1) {
    throw new Error("ADMIN_REVIEW: This Google Form owner is no longer approved for the school. The queued response was not submitted.");
  }

  return actualOwner;
}


/**
 * 12. PROCESS ONE QUEUE JOB
 */
function processFormsQueueJob(job) {
  if (!job || !job.id || !job.payload) {
    throw new Error("Claimed queue job is incomplete.");
  }

  const payload = job.payload;

  try {
    if (!payload.formId) {
      throw new Error(
        "ADMIN_REVIEW: Google Form ID is missing."
      );
    }

    if (
      !payload.candidate ||
      !payload.candidate.fullName ||
      !payload.candidate.admissionNo
    ) {
      throw new Error(
        "ADMIN_REVIEW: Candidate identity is incomplete."
      );
    }

    const form = openFormByReference(payload.formId);

    // Recheck the current school status and Form owner allowlist at submission
    // time. A Form that was approved at extraction can later be reassigned.
    verifyQueuedFormOwner(form.getId(), payload.schoolId);

    getIdentityTextItems(form);

    const mappedAnswers = mapQueueAnswersToFormItems(
      form,
      payload.answers
    );

    const submissionPayload = {
      formId: form.getId(),
      idempotencyKey: payload.idempotencyKey ||
        String(payload.sessionId || job.session_id),

      candidate: {
        fullName: String(payload.candidate.fullName),
        admissionNo: String(payload.candidate.admissionNo)
      },

      answers: mappedAnswers
    };

    const result = submitCandidateAnswers(
      submissionPayload
    );

    if (!result || !result.success || !result.responseId) {
      throw new Error(
        "Google Forms did not return a valid response ID."
      );
    }

    const completed = callSupabaseQueueRpc(
      CBT_QUEUE_CONFIG.COMPLETE_RPC,
      {
        p_queue_id: job.id,
        p_response_id: result.responseId
      }
    );

    if (completed !== true) {
      throw new Error(
        "Google Forms accepted the response, but Supabase did not confirm queue completion. The job will be recovered using its idempotency key."
      );
    }

    Logger.log(JSON.stringify({
      event: "FORMS_QUEUE_SUBMITTED",
      queueId: job.id,
      sessionId: job.session_id,
      responseId: result.responseId,
      candidate: result.candidate,
      submittedQuestions: result.submittedQuestions
    }, null, 2));

    return result;

  } catch (error) {
    const message = error && error.message
      ? error.message
      : String(error);

    Logger.log(
      "QUEUE JOB FAILED: " + job.id + " — " + message
    );

    try {
      markQueueJobFailed(job, message);
    } catch (failureError) {
      Logger.log(
        "COULD NOT UPDATE QUEUE FAILURE STATUS: " +
        failureError.message
      );
    }

    return {
      success: false,
      queueId: job.id,
      message: message
    };
  }
}


/**
 * 13. SCHEDULED QUEUE WORKER
 */
function runFormsQueueWorker() {
  // Prevent overlapping scheduled executions. UserLock is separate from the
  // ScriptLock used by submitCandidateAnswers for Google Forms idempotency.
  const workerLock = LockService.getUserLock();
  if (!workerLock.tryLock(1000)) {
    Logger.log("A TUPS Forms queue worker is already running; this trigger will exit.");
    return;
  }

  const startedAt = Date.now();
  const maxRunMs = 4 * 60 * 1000; // Stay safely inside the five-minute queue lease.
  let processed = 0;

  try {
    getQueueWorkerConfig();

    while (Date.now() - startedAt < maxRunMs) {
      const jobs = callSupabaseQueueRpc(
        CBT_QUEUE_CONFIG.CLAIM_RPC,
        {
          p_lease_minutes: CBT_QUEUE_CONFIG.LEASE_MINUTES
        }
      );

      if (!Array.isArray(jobs) || jobs.length === 0) {
        if (processed === 0) {
          Logger.log("No Google Forms submissions are waiting (claim RPC returned no jobs).");
        }
        break;
      }

      // The database routine atomically claims one job per call.
      const job = jobs[0];
      Logger.log("Processing Google Forms queue job: " + job.id);
      processFormsQueueJob(job);
      processed++;
    }

    Logger.log("TUPS Forms queue worker finished. Jobs processed: " + processed);
  } finally {
    workerLock.releaseLock();
  }
}


/**
 * 14. INSTALL AUTOMATIC WORKER TRIGGER
 *
 * Do not run this during this update.
 * The existing trigger should remain installed.
 */
function installFormsQueueWorkerTrigger() {
  const properties =
    PropertiesService.getScriptProperties();

  if (
    !properties.getProperty(
      CBT_QUEUE_CONFIG.SUPABASE_URL_PROPERTY
    ) ||
    !properties.getProperty(
      CBT_QUEUE_CONFIG.SERVICE_KEY_PROPERTY
    )
  ) {
    throw new Error(
      "Configure the TUPS Supabase URL and service-role key in Script Properties before installing the trigger."
    );
  }

  const triggers = ScriptApp.getProjectTriggers();

  triggers.forEach(function(trigger) {
    if (
      trigger.getHandlerFunction() ===
      CBT_QUEUE_CONFIG.WORKER_HANDLER
    ) {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger(
    CBT_QUEUE_CONFIG.WORKER_HANDLER
  )
    .timeBased()
    .everyMinutes(1)
    .create();

  Logger.log(
    "TUPS CBT Google Forms queue worker installed. It will run every minute."
  );

  return "Queue worker trigger installed.";
}


/**
 * 15. REMOVE AUTOMATIC WORKER TRIGGER
 */
function removeFormsQueueWorkerTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;

  triggers.forEach(function(trigger) {
    if (
      trigger.getHandlerFunction() ===
      CBT_QUEUE_CONFIG.WORKER_HANDLER
    ) {
      ScriptApp.deleteTrigger(trigger);
      removed++;
    }
  });

  Logger.log(
    "Removed queue worker triggers: " + removed
  );

  return removed;
}


/**
 * 16. SECURE WEB APP API
 */
function doPost(e) {
  try {
    if (
      !e ||
      !e.postData ||
      !e.postData.contents
    ) {
      return jsonOutput({
        success: false,
        message: "Request body is missing."
      });
    }

    const request = JSON.parse(
      e.postData.contents
    );

    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request)
    ) {
      return jsonOutput({
        success: false,
        message: "Invalid request format."
      });
    }

    const storedSecret = PropertiesService
      .getScriptProperties()
      .getProperty(CBT_BRIDGE_PROPERTY);

    if (!storedSecret) {
      return jsonOutput({
        success: false,
        message: "Bridge secret has not been configured."
      });
    }

    if (
      typeof request.secret !== "string" ||
      request.secret !== storedSecret
    ) {
      return jsonOutput({
        success: false,
        message: "Unauthorized bridge request."
      });
    }

    if (request.action === "extract_questions") {
      const formReference =
        request.formUrl || request.formId;

      return jsonOutput(
        extractFormQuestions(formReference, request.schoolId, request.examId, request.expectedOwnerEmails)
      );
    }

    if (request.action === "submit_answers") {
      return jsonOutput(
        submitCandidateAnswers(request.payload)
      );
    }

    return jsonOutput({
      success: false,
      message: "Unknown bridge action."
    });

  } catch (error) {
    console.error("TUPS CBT BRIDGE ERROR:", error);

    return jsonOutput({
      success: false,
      message: error && error.message
        ? error.message
        : "An unexpected bridge error occurred."
    });
  }
}


/**
 * 17. JSON OUTPUT
 */
function jsonOutput(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}


/**
 * 18. WEB APP STATUS
 */
function doGet() {
  return jsonOutput({
    success: true,
    service: "TUPS CBT Google Forms Bridge",
    version: CBT_BRIDGE_VERSION,
    message:
      "Bridge is online. Authenticated POST requests are required."
  });
}


/**
 * 19. LIST GOOGLE FORM ITEMS
 */
function listFormItemDetails(formId) {
  const form = openFormByReference(formId);
  const details = form.getItems().map(function(item) {
    let required = "Not applicable";
    if (item.getType() === FormApp.ItemType.TEXT) required = item.asTextItem().isRequired();
    else if (item.getType() === FormApp.ItemType.MULTIPLE_CHOICE) required = item.asMultipleChoiceItem().isRequired();
    return { itemId: String(item.getId()), title: item.getTitle(), type: String(item.getType()), required: required };
  });
  Logger.log(JSON.stringify(details, null, 2));
  return details;
}


/**
 * 20. MANUAL SUBMISSION TESTS
 *
 * WARNING:
 * These functions create REAL Google Forms responses.
 * Do not run them unless explicitly instructed.
 */
/**
 * 21. READ-ONLY SUPABASE CONNECTION TEST
 */
function testSupabaseQueueConnection() {
  const config = getQueueWorkerConfig();
  const endpoint = config.url + "/rest/v1/forms_submission_queue?select=id&limit=1";
  const response = UrlFetchApp.fetch(endpoint, {
    method: "get",
    headers: { apikey: config.serviceKey, Authorization: "Bearer " + config.serviceKey, Accept: "application/json" },
    muteHttpExceptions: true
  });
  if (response.getResponseCode() !== 200) throw new Error("TUPS Supabase connection failed. HTTP " + response.getResponseCode());
  const rows = JSON.parse(response.getContentText() || "[]");
  Logger.log("TUPS SUPABASE CONNECTION: SUCCESS. Queue table is accessible.");
  return { success: true, rowsReturned: rows.length };
}


/**
 * 22. ORIGINAL TEST FORM INSPECTION
 * READ-ONLY DIAGNOSTIC
 */
/**
 * 23. IDENTITY LABEL DIAGNOSTIC
 *
 * READ-ONLY.
 */
function inspectFormIdentityLabels(formId) {
  const form = openFormByReference(formId);

  const details = form.getItems()
    .filter(function(item) {
      return item.getType() === FormApp.ItemType.TEXT;
    })
    .map(function(item) {
      return {
        itemId: String(item.getId()),
        title: item.getTitle(),
        normalizedTitle: normalizeQuestionText(item.getTitle()),
        normalizedIdentityLabel: normalizeIdentityLabel(item.getTitle()),
        identityType: getIdentityLabelType(item.getTitle()),
        required: item.asTextItem().isRequired()
      };
    });

  Logger.log(JSON.stringify({
    formTitle: form.getTitle(),
    formId: form.getId(),
    textQuestions: details
  }, null, 2));

  const identity = getIdentityTextItems(form);

  Logger.log("IDENTITY MATCHING: SUCCESS");
  Logger.log("Name question: " + identity.fullName.getTitle());
  Logger.log("Admission question: " + identity.admissionNo.getTitle());

  return details;
}


/**
 * 24. IDENTITY ALIAS SELF-TEST
 *
 * READ-ONLY.
 * Does not access Google Forms or create submissions.
 */
function testIdentityLabelMatching() {
  const tests = [
    ["Name", "fullName"],
    ["Full Name", "fullName"],
    ["FULL NAME", "fullName"],
    ["Student Name", "fullName"],
    ["Candidate Name", "fullName"],
    ["Student Full Name", "fullName"],
    ["Candidate Full Name", "fullName"],
    ["CANDIDATE   FULL   NAME", "fullName"],
    ["CandidateFullName", "fullName"],
    ["  student full name:  ", "fullName"],
    ["Admission Number", "admissionNo"],
    ["ADMISSION NUMBER", "admissionNo"],
    ["Admission No", "admissionNo"],
    ["Admission NO.", "admissionNo"],
    ["Admission N0", "admissionNo"],
    ["AdmissionNumber", "admissionNo"],
    ["Admission   Number:", "admissionNo"]
  ];

  const results = tests.map(function(test) {
    const actual = getIdentityLabelType(test[0]);

    return {
      label: test[0],
      expected: test[1],
      actual: actual,
      passed: actual === test[1]
    };
  });

  const failed = results.filter(function(result) {
    return !result.passed;
  });

  Logger.log(JSON.stringify(results, null, 2));

  if (failed.length > 0) {
    throw new Error(
      failed.length + " identity label matching test(s) failed."
    );
  }

  Logger.log(
    "IDENTITY ALIAS TEST: ALL " +
    results.length +
    " TESTS PASSED."
  );

  return {
    success: true,
    totalTests: results.length,
    passed: results.length,
    failed: 0,
    results: results
  };
}