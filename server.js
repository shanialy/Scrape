const express = require("express");
const axios = require("axios");
const cheerio = require("cheerio");
const e = require("express");

const app = express();

function clean(text) {
  return text?.replace(/\s+/g, " ").trim() || null;
}

function getByLabel($, label) {
  const el = $(`td:contains("${label}")`).first();
  return clean(el.next().text());
}

function parseTrademark(html) {
  const $ = cheerio.load(html);

  const data = {};

  data.basicInfo = {
    applicationTitle: clean($("div.summary div").first().text()),
    serialNumber: getByLabel($, "Serial number:"),
    mark: getByLabel($, "Mark:"),
    markFormat: getByLabel($, "Mark format:"),
    filingDate: getByLabel($, "Filing date:"),
    docketNumber: getByLabel($, "Docket number:"),
    ownerName: getByLabel($, "Owner name:"),
    amountPaid: getByLabel($, "Amount paid:"),
  };

  data.markDetails = {
    literalElement: clean($("div:contains('Literal element')").next().text()),
    description: clean($("div:contains('Mark Description')").next().text()),
    image: $("img.img-mark").attr("src") || null,
  };

  data.owner = {
    name: getByLabel($, "*Name"),
    entityType: getByLabel($, "Entity type"),
    jurisdiction: getByLabel($, "Place of organization/citizenship"),
    addressLine1: getByLabel($, "*Address line 1"),
    city: getByLabel($, "*City"),
    state: getByLabel($, "*State/territory"),
    zip: getByLabel($, "*Zip/postal code"),
    country: getByLabel($, "*Country/region/jurisdiction/territory"),
    email: getByLabel($, "*Email address"),
  };

  data.attorney = {
    name: getByLabel($, "*Name"),
    lawFirm: getByLabel($, "Law firm"),
    address: {
      line1: getByLabel($, "*Address line 1"),
      city: getByLabel($, "*City"),
      state: getByLabel($, "*State/territory"),
      zip: getByLabel($, "*Zip/postal code"),
      country: getByLabel($, "*Country/region/jurisdiction/territory"),
    },
    email: getByLabel($, "*Email address"),
    phone: getByLabel($, "Primary telephone number"),
  };

  data.correspondence = {
    name: getByLabel($, "*Correspondence name"),
    email: getByLabel($, "*Primary correspondence email address"),
    docketNumber: getByLabel($, "Docket or reference number"),
  };

  data.classes = [];

  $("td").each((_, el) => {
    const text = $(el).text();

    if (text.includes("International Class")) {
      const classNumber = text.match(/\d{3}/)?.[0];

      const goods = $(el)
        .closest("table")
        .find("td span")
        .map((_, s) => clean($(s).text()))
        .get();

      data.classes.push({
        class: classNumber,
        goodsAndServices: goods.filter(Boolean),
      });
    }
  });

  data.specimen = [];

  $("table").each((_, table) => {
    const tableText = $(table).text();

    if (tableText.includes("Specimen Information")) {
      data.specimen.push({
        firstUseAnywhere: clean(
          $(table).find("td:contains('First use anywhere date')").next().text(),
        ),
        firstUseCommerce: clean(
          $(table)
            .find("td:contains('First use in commerce date')")
            .next()
            .text(),
        ),
        fileName: $(table).find("a").attr("href") || null,
        url: clean($(table).find("td:contains('URL')").next().text()),
        description: clean(
          $(table).find("td:contains('Description')").next().text(),
        ),
      });
    }
  });

  data.attorneyRegistration = {
    barNumber: getByLabel($, "*Bar membership or registration number"),
    jurisdiction: getByLabel($, "*Jurisdiction"),
    yearOfAdmission: getByLabel($, "*Year of admission"),
  };

  data.fees = {
    filingOption: getByLabel($, "Application filing option"),
    numberOfClasses: getByLabel($, "Number of classes"),
    baseFeePerClass: getByLabel($, "Base application fee, per class"),
    freeFormFee: getByLabel($, "Free form fee, per class"),
    excessCharacterFee: getByLabel($, "Excess character fee"),
    totalFeesPaid: getByLabel($, "Total fees paid"),
  };

  data.signature = {
    electronicSignature: getByLabel($, "Electronic Signature"),
    signatoryName: getByLabel($, "Signatory's name"),
    position: getByLabel($, "Signatory's position"),
    dateSigned: getByLabel($, "Date signed"),
    method: getByLabel($, "Signature method"),
  };

  return data;
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const randomDelay = () => {
  return Math.floor(Math.random() * 6000) + 3000; // 3s - 9s
};

// retry wrapper
const fetchWithRetry = async (url, options, retries = 3) => {
  try {
    return await axios.get(url, options);
  } catch (err) {
    if (retries > 0) {
      console.log("Retrying request... remaining:", retries);
      await delay(8000);
      return fetchWithRetry(url, options, retries - 1);
    }
    throw err;
  }
};

// app.get("/api/trademark-search", async (req, res) => {
//   try {
//     const { keyword } = req.query;

//     if (!keyword) {
//       return res.status(400).json({
//         success: false,
//         message: "keyword query param is required",
//       });
//     }

//     const pageSize = 10; // IMPORTANT: keep small
//     const MAX_RECORDS = 100; // safety limit

//     let from = 0;
//     let hasMore = true;

//     let allHits = [];

//     // =========================
//     // PAGINATION LOOP
//     // =========================
//     while (hasMore) {
//       await delay(randomDelay());

//       const searchPayload = {
//         query: {
//           bool: {
//             must: [
//               {
//                 bool: {
//                   should: [
//                     {
//                       match_phrase: {
//                         WM: { query: keyword, boost: 5 },
//                       },
//                     },
//                     {
//                       match: {
//                         WM: { query: keyword, boost: 2 },
//                       },
//                     },
//                     {
//                       match_phrase: {
//                         PM: { query: keyword, boost: 2 },
//                       },
//                     },
//                   ],
//                 },
//               },
//             ],
//             filter: [{ term: { LD: "false" } }],
//           },
//         },
//         size: pageSize,
//         from,
//         track_total_hits: true,
//       };

//       console.log("Fetching page from:", from);

//       const searchResponse = await axios.post(
//         "https://tmsearch.uspto.gov/prod-stage-v1-0-0/tmsearch",
//         searchPayload,
//         {
//           timeout: 30000,
//           headers: {
//             accept: "application/json, text/plain, */*",
//             "content-type": "application/json",
//             origin: "https://tmsearch.uspto.gov",
//             referer: "https://tmsearch.uspto.gov/search/search-results",
//             "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
//           },
//         },
//       );

//       const hits = searchResponse?.data?.hits?.hits || [];

//       allHits.push(...hits);

//       console.log("Fetched hits:", hits.length);

//       if (hits.length < pageSize || allHits.length >= MAX_RECORDS) {
//         hasMore = false;
//       } else {
//         from += pageSize;
//       }
//     }

//     // =========================
//     // DETAIL FETCHING
//     // =========================
//     const dataArray = [];

//     for (const element of allHits) {
//       try {
//         await delay(randomDelay());

//         const url = `https://tsdrsec.uspto.gov/ts/cd/tmcasedoc/pageproxy?url=/casedoc/cms/case/${element.id}/tmdocument/NEWAPP0000.XML&caseid=sn${element.id}`;

//         const response = await fetchWithRetry(
//           url,
//           {
//             timeout: 30000,
//             responseType: "text",
//             headers: {
//               "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
//               Referer: "https://tsdr.uspto.gov/",
//             },
//           },
//           3,
//         );

//         const parsed = parseTrademark(response.data);
//         dataArray.push(parsed);
//       } catch (err) {
//         console.log("Failed for ID:", element.id, err.message);
//       }
//     }

//     return res.json({
//       success: true,
//       total: dataArray.length,
//       data: dataArray,
//     });
//   } catch (error) {
//     console.error(error?.response?.data || error.message);

//     return res.status(500).json({
//       success: false,
//       message: "Failed to fetch trademark data",
//       error: error?.response?.data || error.message,
//     });
//   }
// });

app.get("/api/trademark-search", async (req, res) => {
  try {
    const { keyword } = req.query;

    if (!keyword) {
      return res.status(400).json({
        success: false,
        message: "keyword query param is required",
      });
    }

    // STEP 1 - Search trademarks
    const searchPayload = {
      query: {
        bool: {
          must: [
            {
              bool: {
                should: [
                  {
                    match_phrase: {
                      WM: {
                        query: keyword,
                        boost: 5,
                      },
                    },
                  },
                  {
                    match: {
                      WM: {
                        query: keyword,
                        boost: 2,
                      },
                    },
                  },
                  {
                    match_phrase: {
                      PM: {
                        query: keyword,
                        boost: 2,
                      },
                    },
                  },
                ],
              },
            },
          ],
          filter: [
            {
              term: {
                LD: "false",
              },
            },
          ],
        },
      },
      size: 50,
      from: 0,
      track_total_hits: true,
      _source: [
        "id",
        "wordmark",
        "ownerName",
        "registrationId",
        "goodsAndServices",
        "filedDate",
        "alive",
      ],
    };

    const searchResponse = await axios.post(
      "https://tmsearch.uspto.gov/prod-stage-v1-0-0/tmsearch",
      searchPayload,
      {
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json",
          origin: "https://tmsearch.uspto.gov",
          referer: "https://tmsearch.uspto.gov/search/search-results",
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
        },
      },
    );

    const hits = searchResponse?.data?.hits?.hits || [];
    const dataArray = [];

    for (
      let index = 0;
      index < searchResponse?.data?.hits?.hits.length;
      index++
    ) {
      const element = searchResponse?.data?.hits?.hits[index];
      try {
        const url = `https://tsdrsec.uspto.gov/ts/cd/tmcasedoc/pageproxy?url=/casedoc/cms/case/${element.id}/tmdocument/NEWAPP0000.XML&caseid=sn${element.id}`;
        const response = await axios.get(url, {
          headers: {
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            Pragma: "no-cache",
            Referer: "https://tsdr.uspto.gov/",
            "Sec-Fetch-Dest": "iframe",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "same-site",
            "Sec-Fetch-User": "?1",
            "Upgrade-Insecure-Requests": "1",
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
            "sec-ch-ua":
              '"Chromium";v="148", "Google Chrome";v="148", "Not/A)Brand";v="99"',
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": '"Windows"',
          },
          responseType: "text",
        });

        const parsed = parseTrademark(response.data);

        dataArray.push({ serialNo: element.id, ...parsed });
      } catch (error) {
        console.error(`Error fetching/parsing trademark ${element.id}:`);
      }
    }

    return res.json({
      success: true,
      data: dataArray,
    });
  } catch (error) {
    console.error(error?.response?.data || error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch trademark data",
      error: error?.response?.data || error.message,
    });
  }
});

app.get("/api", async (req, res) => {
  try {
    const url =
      "https://tsdrsec.uspto.gov/ts/cd/tmcasedoc/pageproxy?url=/casedoc/cms/case/99622529/tmdocument/NEWAPP0000.XML&caseid=sn99622529";

    const response = await axios.get(url, {
      headers: {
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        Pragma: "no-cache",
        Referer: "https://tsdr.uspto.gov/",
        "Sec-Fetch-Dest": "iframe",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "same-site",
        "Sec-Fetch-User": "?1",
        "Upgrade-Insecure-Requests": "1",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
        "sec-ch-ua":
          '"Chromium";v="148", "Google Chrome";v="148", "Not/A)Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',

        // ⚠️ Cookies (important if site blocks without them)
        // Cookie:
        //   "_ga=GA1.1.1780451939.1779157148; _ga_CD30TTEK1F=GS2.1.s1779225432$o1$g1$t1779225460$j32$l0$h0; _ga_6K78XHX69P=GS2.1.s1779225614$o2$g0$t1779225614$j60$l0$h0; _ga_CSLL4ZEK4L=GS2.1.s1779225432$o2$g1$t1779225617$j56$l0$h0; TS013e677a=01874167c76f215912661d704b013c7976d7499fa1db78e54cc8c1926dcb9f84e24c703e7188c2ec821ec3b7dc0093f3647fa5275b; TSd1d53042027=08591d7655ab2000f433d2d6f3d84e0365b1018b50483a38c588fa8447828893ee8f8ed0198fafce083cb4eaea113000b6a7ecfe7acc5c8bfe89fa3003d70ad96b8a61a8e1d8868804613609fa8523a102f2cf6f3b7a80b10bb130ce06402aa5",
      },
      responseType: "text",
    });

    const parsed = parseTrademark(response.data);

    return res.json({
      success: true,
      data: parsed,
    });

    console.log(response.data);
  } catch (error) {
    console.error("Error:", error.response?.status, error.message);
  }
});

app.listen(4000, () => {
  console.log("Server running on port 4000");
});
